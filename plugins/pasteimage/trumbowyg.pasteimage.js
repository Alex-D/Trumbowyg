/* ===========================================================
 * trumbowyg.pasteimage.js v1.1
 * Basic base64 paste plugin for Trumbowyg
 * http://alex-d.github.com/Trumbowyg
 * ===========================================================
 * Author : Alexandre Demode (Alex-D)
 *          Twitter : @AlexandreDemode
 *          Website : alex-d.fr
 */

(function ($) {
    'use strict';

    var defaultOptions = {
        maxFileSize: 0,     // Maximum image size, in bytes. 0 means unlimited.
        maxWidth: 0,        // Maximum image width, in px, when compress is enabled. 0 means unlimited.
        maxHeight: 0,       // Maximum image height, in px, when compress is enabled. 0 means unlimited.

        // Compression of images which are too large: false, true, or an object overriding defaultCompressOptions.
        // When enabled, an image bigger than maxFileSize, maxWidth or maxHeight is
        // resized and/or re-encoded through a canvas instead of being ignored.
        compress: false,
        onError: undefined  // Called when an image can't be pasted: function (message, file) {}
    };

    var defaultCompressOptions = {
        resize: true,                       // Allowed to reduce the image dimensions
        reencode: true,                     // Allowed to change the image format and quality
        mimeType: 'auto',                   // 'auto' keeps the input format when possible, or 'image/jpeg', 'image/webp'
        quality: 0.8,                       // Starting quality of lossy formats, between 0 and 1
        minQuality: 0.5,                    // Quality floor, dimensions are reduced below it
        minScale: 0.25,                     // Dimensions floor, as a fraction of the dimensions fitting maxWidth/maxHeight (aspect ratio is kept)
        maxInputFileSize: 25 * 1024 * 1024  // Images bigger than this, in bytes, are not even decoded. 0 means unlimited.
    };

    var LOSSY_TYPES = ['image/jpeg', 'image/webp'],
        MAX_SCALE_STEPS = 20, // Safety net on the number of canvas encodings, the real floor is minScale
        SCALE_STEP = 0.8;

    $.extend(true, $.trumbowyg, {
        langs: {
            // jshint camelcase:false
            en: {
                pasteImageTooLarge: 'This image is too large, even after compression. Please use a smaller image.',
                pasteImageUnreadable: 'This image could not be read.'
            },
            fr: {
                pasteImageTooLarge: 'Cette image est trop lourde, même après compression. Merci d\'utiliser une image plus petite.',
                pasteImageUnreadable: 'Cette image n\'a pas pu être lue.'
            }
        }
    });

    var encoderSupport = {};

    function canEncode(mimeType) {
        if (!(mimeType in encoderSupport)) {
            var canvas = document.createElement('canvas');
            canvas.width = canvas.height = 1;
            // Browsers which can't encode a type silently return a PNG instead
            encoderSupport[mimeType] = canvas.toDataURL(mimeType).indexOf('data:' + mimeType) === 0;
        }
        return encoderSupport[mimeType];
    }

    function dataUrlBytes(dataUrl) {
        var commaIndex = dataUrl.indexOf(','),
            payloadLength = dataUrl.length - commaIndex - 1,
            isBase64 = dataUrl.slice(0, commaIndex).indexOf(';base64') !== -1;

        return isBase64 ? Math.floor(payloadLength * 3 / 4) : payloadLength;
    }

    function fitsFileSize(bytes, options) {
        return !options.maxFileSize || bytes <= options.maxFileSize;
    }

    function fitsDimensions(img, options) {
        return (!options.maxWidth || img.naturalWidth <= options.maxWidth) &&
            (!options.maxHeight || img.naturalHeight <= options.maxHeight);
    }

    function readAsDataUrl(file) {
        return new Promise(function (resolve, reject) {
            var reader = new FileReader();
            reader.onload = function (event) {
                resolve(event.target.result);
            };
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });
    }

    function loadImage(file) {
        return new Promise(function (resolve, reject) {
            var url = URL.createObjectURL(file),
                img = new Image();

            img.onload = function () {
                URL.revokeObjectURL(url);
                if (img.naturalWidth && img.naturalHeight) {
                    resolve(img);
                } else {
                    reject();
                }
            };
            img.onerror = function () {
                URL.revokeObjectURL(url);
                reject();
            };
            img.src = url;
        });
    }

    function isLossy(mimeType) {
        return LOSSY_TYPES.indexOf(mimeType) !== -1;
    }

    // compress: false | true | {...} => null | full compress options
    function normalizeCompressOptions(compress) {
        if (!compress) {
            return null;
        }
        return $.extend({}, defaultCompressOptions, compress === true ? {} : compress);
    }

    // Output formats to try, in order of preference
    function outputTypes(inputType, compressOptions) {
        if (!compressOptions.reencode) {
            // Resizing only: keep the input format, or give up when the browser can't encode it (GIF, BMP...)
            return canEncode(inputType) ? [inputType] : [];
        }

        if (compressOptions.mimeType !== 'auto') {
            return [canEncode(compressOptions.mimeType) ? compressOptions.mimeType : 'image/jpeg'];
        }

        // Keep the input format first, then fall back to a lossy one. WebP keeps the transparency, JPEG doesn't.
        var types = canEncode(inputType) ? [inputType] : [],
            lossyType = canEncode('image/webp') ? 'image/webp' : 'image/jpeg';

        if (!isLossy(inputType)) {
            types.push(lossyType);
        }
        return types;
    }

    function qualitiesFor(mimeType, compressOptions) {
        if (!isLossy(mimeType) || !compressOptions.reencode) {
            return [compressOptions.quality];
        }

        var qualities = [];
        // Rounded to avoid 0.7999999 floating point steps
        for (var q = compressOptions.quality; q >= compressOptions.minQuality - 1e-9; q = Math.round((q - 0.1) * 100) / 100) {
            qualities.push(q);
        }
        return qualities.length ? qualities : [compressOptions.quality];
    }

    function draw(img, canvas, scale, mimeType) {
        var context = canvas.getContext('2d');

        // Resizing the canvas also clears it
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        if (mimeType === 'image/jpeg') {
            // JPEG has no alpha channel: paint transparent areas in white instead of black
            context.fillStyle = '#fff';
            context.fillRect(0, 0, canvas.width, canvas.height);
        }
        context.drawImage(img, 0, 0, canvas.width, canvas.height);
    }

    // Search for the best encoding which fits maxFileSize and is smaller than the original file.
    // Dimensions are only reduced when changing the format and quality isn't enough,
    // and never below minScale of the dimensions fitting maxWidth and maxHeight.
    // Returns null when no encoding fits.
    function encode(img, file, options, compressOptions) {
        var types = outputTypes(file.type, compressOptions),
            scale = Math.min(
                1,
                options.maxWidth ? options.maxWidth / img.naturalWidth : 1,
                options.maxHeight ? options.maxHeight / img.naturalHeight : 1
            ),
            // The floor is relative to the dimensions which fit maxWidth and maxHeight
            minScale = scale * Math.max(0, Math.min(1, compressOptions.minScale || 0)),
            canvas = document.createElement('canvas');

        if (types.length === 0 || (scale < 1 && !compressOptions.resize)) {
            return null;
        }

        for (var step = 0; step < MAX_SCALE_STEPS; step += 1) {
            for (var t = 0; t < types.length; t += 1) {
                var mimeType = types[t];

                // Same lossless format at the same dimensions: nothing to gain
                if (scale === 1 && mimeType === file.type && !isLossy(mimeType)) {
                    continue;
                }

                draw(img, canvas, scale, mimeType);

                var qualities = qualitiesFor(mimeType, compressOptions);
                for (var q = 0; q < qualities.length; q += 1) {
                    var dataUrl = canvas.toDataURL(mimeType, qualities[q]),
                        bytes = dataUrlBytes(dataUrl);

                    // Guardrail: never insert an image heavier than the original one
                    if (bytes < file.size && fitsFileSize(bytes, options)) {
                        return dataUrl;
                    }
                }
            }

            if (!compressOptions.resize || scale <= minScale) {
                break;
            }
            // The last attempt is made exactly at the floor
            scale = Math.max(scale * SCALE_STEP, minScale);
        }

        return null;
    }

    // Resolves with the data URL to insert, compressed only when the image is too large
    function compress(file, options, compressOptions, lang) {
        if (compressOptions.maxInputFileSize > 0 && file.size > compressOptions.maxInputFileSize) {
            return Promise.reject(new Error(lang.pasteImageTooLarge));
        }

        return loadImage(file).then(function (img) {
            if (fitsFileSize(file.size, options) && fitsDimensions(img, options)) {
                return readAsDataUrl(file);
            }

            var dataUrl = encode(img, file, options, compressOptions);
            if (dataUrl === null) {
                throw new Error(lang.pasteImageTooLarge);
            }
            return dataUrl;
        }, function () {
            throw new Error(lang.pasteImageUnreadable);
        });
    }

    $.extend(true, $.trumbowyg, {
        plugins: {
            pasteImage: {
                init: function (trumbowyg) {
                    trumbowyg.o.plugins.pasteImage = $.extend({},
                        defaultOptions,
                        trumbowyg.o.plugins.pasteImage || {}
                    );

                    var options = trumbowyg.o.plugins.pasteImage,
                        compressOptions = normalizeCompressOptions(options.compress);

                    function insertImage(dataUrl) {
                        trumbowyg.execCmd('insertImage', dataUrl, false, true);
                    }

                    function reportError(file) {
                        return function (error) {
                            if (typeof options.onError === 'function') {
                                options.onError(error && error.message ? error.message : String(error), file);
                            }
                        };
                    }

                    trumbowyg.pasteHandlers.push(function (pasteEvent) {
                        try {
                            var items = (pasteEvent.originalEvent || pasteEvent).clipboardData.items,
                                files = [],
                                file;

                            for (var i = items.length - 1; i >= 0; i -= 1) {
                                if (items[i].type.match(/^image\//)) {
                                    file = items[i].getAsFile();

                                    // Validate file size, unless too large images get compressed
                                    if (!compressOptions && !fitsFileSize(file.size, options)) {
                                        continue;
                                    }

                                    files.push(file);
                                }
                            }

                            if (files.length === 0) {
                                return;
                            }

                            pasteEvent.stopPropagation();
                            pasteEvent.preventDefault();

                            if (!compressOptions) {
                                files.forEach(function (file) {
                                    readAsDataUrl(file).then(insertImage, reportError(file));
                                });
                                return;
                            }

                            // Compression takes a while: keep the caret position in case the focus moves meanwhile
                            trumbowyg.saveRange();
                            var isFirstImage = true;

                            // Compress the images one after another, to insert them in order
                            files.reduce(function (chain, file) {
                                return chain.then(function () {
                                    return compress(file, options, compressOptions, trumbowyg.lang)
                                        .then(function (dataUrl) {
                                            if (isFirstImage) {
                                                trumbowyg.restoreRange();
                                                isFirstImage = false;
                                            }
                                            insertImage(dataUrl);
                                        }, reportError(file));
                                });
                            }, Promise.resolve());
                        } catch (c) {
                        }
                    });
                }
            }
        }
    });
})(jQuery);
