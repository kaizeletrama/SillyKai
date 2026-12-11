import { extension_settings, getContext } from "../../../extensions.js";
import {
    eventSource,
    event_types,
    updateMessageBlock,
    saveSettingsDebounced,
    Generate,
    addOneMessage,
    ensureSwipes,
    syncMesToSwipe,
    syncSwipeToMes,
    updateSwipeCounter,
    cancelDebouncedChatSave,
    saveChatDebounced,
    refreshSwipeButtons,
} from '../../../../script.js';

const extensionName = "SillyKai";
const extensionFolderPath = `scripts/extensions/third-party/${extensionName}`;
const defaultSettings = {
    enabled: true,
    midChatSwipeEnabled: true,
    postProcessingEnabled: false,
    // per-method postprocessing defaults
    removeThoughtsEnabled: true,
    removeThoughtsOpen: '<think>',
    removeThoughtsClose: '</think>',
    removeCharactersEnabled: false,
    removeCharactersChars: '',
    fixNewlinesEnabled: false,
    excludeBracketEnabled: false,
};

// Blank characters: ordinary whitespace (includes U+0020) plus the
// Braille Pattern Blank U+2800, which JS trim() and \s do NOT treat as blank.
// Both are kept exactly as typed; they are only recognised, never swapped.
const BLANK_CLASS = '[\\s\\u2800]';
const LEAD_BLANK_RE = new RegExp(`^${BLANK_CLASS}+`);
const TRAIL_BLANK_RE = new RegExp(`${BLANK_CLASS}+$`);

function trimBlank(s) {
    return String(s).replace(LEAD_BLANK_RE, '').replace(TRAIL_BLANK_RE, '');
}

let messageColorsObserver = null;

// Supporting full Unicode letters/numbers for names.
// Names/descriptors are plain words -- they never contain sentence
// punctuation -- so excluding it stops the lazy middle section from
// wandering past the end of a line of dialogue while hunting for some
// unrelated "(...)：" further down the text. Lengths are also capped so a
// match can never run away across a huge stretch of unrelated text.

jQuery(async () => {
    const settingsHtml = await $.get(`${extensionFolderPath}/settings.html`);
    $("#extensions_settings").append(settingsHtml);

    await loadSettings();

    $("#send_but").on("click", function (e) {
        const shouldSend = modifyUserInput();
        if (!shouldSend) {
            e.preventDefault();
            e.stopPropagation();
            return false;
        }
    });

    $("#send_textarea").on("keydown", function (event) {
        if (event.key === "Enter" && !event.shiftKey) {
            const shouldSend = modifyUserInput();
            if (!shouldSend) {
                event.preventDefault();
                event.stopPropagation();
                return false;
            }
        }
    });

    setupMessageColorsObserver();

    if (extension_settings[extensionName].messageColorsEnabled) {
        applyMessageColorsToExistingMessages();
    }

    setupMidChatSwipe();

    try {
        eventSource.makeFirst(event_types.CHARACTER_MESSAGE_RENDERED, async (messageId) => {
            try {
                console.debug(`[SillyKai] CHARACTER_MESSAGE_RENDERED received for ${messageId}`);
                if (!extension_settings[extensionName].postProcessingEnabled) return;

                // If the message is already finished, process immediately.
                const ctxNow = getContext();
                const msgNow = ctxNow?.chat?.[messageId];
                if (msgNow && msgNow.gen_finished) {
                    console.debug(`[SillyKai] message ${messageId} already finished — running postProcess`);
                    const original = msgNow.mes ?? '';
                    const processed = await postProcess(original, msgNow);
                    if (typeof processed === 'string' && processed !== original) {
                        if (typeof msgNow.extra !== 'object') msgNow.extra = {};
                        msgNow.mes = processed;
                        updateMessageBlock(Number(messageId), msgNow);
                        console.debug(`[SillyKai] postProcess changed message ${messageId}`);
                    } else {
                        console.debug(`[SillyKai] postProcess made no changes for message ${messageId}`);
                    }
                    return;
                }

                // Otherwise attach a temporary event listener that will run when the
                // message is rendered again (which the app emits when streaming finishes).
                const timeoutMs = 10000;
                let timeoutHandle = null;

                console.debug(`[SillyKai] attaching followHandler for message ${messageId}`);

                const followHandler = async (mid) => {
                    if (mid !== messageId) return;
                    console.debug(`[SillyKai] followHandler triggered for ${mid}`);
                    try {
                        const ctx2 = getContext();
                        const msg2 = ctx2?.chat?.[mid];
                        if (!msg2) return;
                        if (!msg2.gen_finished) {
                            console.debug(`[SillyKai] message ${mid} still streaming (gen_finished not set)`);
                            return; // still streaming, wait for next event
                        }

                        const original = msg2.mes ?? '';
                        const processed = await postProcess(original, msg2);
                        if (typeof processed === 'string' && processed !== original) {
                            if (typeof msg2.extra !== 'object') msg2.extra = {};
                            msg2.mes = processed;
                            updateMessageBlock(Number(mid), msg2);
                            console.debug(`[SillyKai] postProcess applied for message ${mid}`);
                        } else {
                            console.debug(`[SillyKai] postProcess made no changes for message ${mid}`);
                        }
                    } catch (e) {
                        console.error('[SillyKai] followHandler error', e);
                    } finally {
                        try { eventSource.removeListener(event_types.CHARACTER_MESSAGE_RENDERED, followHandler); } catch (e) {}
                        if (timeoutHandle) {
                            clearTimeout(timeoutHandle);
                            timeoutHandle = null;
                        }
                    }
                };

                eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, followHandler);
                timeoutHandle = setTimeout(() => {
                    try { eventSource.removeListener(event_types.CHARACTER_MESSAGE_RENDERED, followHandler); } catch (e) {}
                    console.debug(`[SillyKai] followHandler timeout for message ${messageId}`);
                }, timeoutMs);
            } catch (err) {
                console.error('[SillyKai] postProcess handler error', err);
            }
        });
    } catch (err) {
        console.warn('SillyKai: could not attach postProcess handler', err);
    }
});


function modifyUserInput() {
    let userInput = trimBlank($('#send_textarea').val());

    if (userInput === "//aq") {
        const currentState = extension_settings[extensionName].enabled;
        const newState = !currentState;
        extension_settings[extensionName].enabled = newState;
        $('#sillykai-toggle').prop('checked', newState);

        toastr.info(`AutoQuote ${newState ? "enabled" : "disabled"}`);

        $('#send_textarea').val('');
        return false;
    }

    if (!extension_settings[extensionName].enabled) {
        return true;
    }

    let arr = userInput.split("\n");
    let modifiedInput = "";
    for (let line of arr){
        modifiedInput += modifyLine(line);
    }
    modifiedInput = trimBlank(modifiedInput);
    $('#send_textarea').val(modifiedInput);

    return true;
}

function modifyLine(inputLine){
    inputLine = inputLine.replaceAll("\"", "");
    let arr = inputLine.split("*");
    let output = "";
    let inside = false;

    for (let i = 0; i < arr.length; i++) {
        let chunk = arr[i];
        if (!inside) {
            const core = trimBlank(chunk);
            if (!core) {
                // Chunk is only blanks (U+0020 and/or U+2800): keep it as-is, no quotes.
                output += chunk;
            } else {
                // Keep leading/trailing blanks outside the quotes, untouched.
                const start = chunk.indexOf(core);
                const leading = chunk.slice(0, start);
                const trailing = chunk.slice(start + core.length);
                output += leading + '"' + core + '"' + trailing;
            }
            inside = true;
        } else {
            chunk = '*' + chunk + '*';
            output += chunk;
            inside = false;
        }
    }

    const asteriskEnabled = extension_settings[extensionName].asteriskEnabled;
    if (!asteriskEnabled) {
        output = output.replaceAll('*', '');
    }
    return output + "\n";
}

async function postProcess(messageText, messageObj) {
    try {
        if (typeof messageText !== 'string') return messageText;
        if (!extension_settings[extensionName].postProcessingEnabled) return messageText;

        let text = messageText;

        // 0. Remove thoughts first, before anything else touches the text
        if (extension_settings[extensionName].removeThoughtsEnabled) {
            text = removethoughts(
                text,
                extension_settings[extensionName].removeThoughtsOpen,
                extension_settings[extensionName].removeThoughtsClose
            );
        }

        // 1. Set aside the first [...] block so it is never touched
        let head = '';
        let sep = '';
        if (extension_settings[extensionName].excludeBracketEnabled) {
            const parts = splitLeadingBracket(text);
            if (parts) {
                head = parts.head;
                sep = parts.sep;
                text = parts.body;
            }
        }

        // 2. Fix line breaks and speaker boundaries second
        if (extension_settings[extensionName].fixNewlinesEnabled) {
            text = fixnewlines(text);
        }

        // 3. Strip configured characters last
        if (extension_settings[extensionName].removeCharactersEnabled) {
            const chars = String(extension_settings[extensionName].removeCharactersChars || '');
            text = removecharacters(text, chars);
        }

        // Re-attach the excluded block exactly as it was
        return head ? head + sep + text : text;
    } catch (err) {
        console.error('SillyKai postProcess error', err);
        return messageText;
    }
}

// Splits off a leading [...] block (nested brackets are handled).
// Returns { head, sep, body }: head is the bracket block (with any leading
// blanks), sep is the whitespace between it and the rest, body is the rest.
function splitLeadingBracket(text) {
    const m = text.match(/^[\s\u2800]*\[/);
    if (!m) return null;

    let depth = 0;
    let end = -1;
    for (let i = m[0].length - 1; i < text.length; i++) {
        if (text[i] === '[') depth++;
        else if (text[i] === ']') {
            depth--;
            if (depth === 0) { end = i; break; }
        }
    }
    if (end === -1) return null; // unclosed bracket: don't exclude anything

    const head = text.slice(0, end + 1);
    const rest = text.slice(end + 1);
    const sep = rest.match(/^[\s\u2800]*/)[0];
    return { head, sep, body: rest.slice(sep.length) };
}

function removethoughts(text, open, close) {
    open = (open ?? '').trim() || '<think>';
    close = (close ?? '').trim() || '</think>';

    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let out = String(text);

    // Remove every complete open...close pair (multi-line, non-greedy)
    out = out.replace(new RegExp(`${esc(open)}[\\s\\S]*?${esc(close)}`, 'g'), '');

    // Closing wrapper with no opener (some APIs strip the opening tag):
    // drop everything up to and including the last stray closer
    const lastClose = out.lastIndexOf(close);
    if (lastClose !== -1) {
        out = out.slice(lastClose + close.length);
    }

    return trimBlank(out);
}

function removecharacters(text, charsCsv) {
    if (!charsCsv) return text;

    // Note: no blank-trimming here, so U+2800 entered by the user stays a
    // literal character to remove, distinct from U+0020.
    const parts = charsCsv.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length === 0) return text;

    const escaped = parts.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const pattern = new RegExp(`(${escaped.join('|')})`, 'gu');
    return String(text).replace(pattern, '');
}

function fixnewlines(text) {
    if (typeof text !== 'string' || !text) return text;

    // Word characters: letters, combining marks (Bangla matras / hasanta),
    // numbers, underscore, and ZWNJ/ZWJ used inside Bangla conjuncts.
    const WORD_CHARS = '\\p{L}\\p{M}\\p{N}_\\u200c\\u200d';

    // Name prefix, with the Bangla danda (। ॥) excluded as sentence punctuation.
    // Blank runs between parts may be U+0020 or U+2800.
    const NAME_PREFIX_SOURCE = '[\\p{L}\\p{N}_][^:\\n()."\'?!,।॥]{0,40}?(?:[\\s\\u2800]*\\([^)\\n]{0,60}\\)){1,3}[\\s\\u2800]*:';

    // Step 1: repair a name split across a raw newline (Unicode-aware).
    const splitName = new RegExp(
        `([${WORD_CHARS}]+)[ \\t\\u2800]*\\r?\\n[ \\t\\u2800]*([${WORD_CHARS}]+[\\s\\u2800]*\\([^)\\n]+\\))`,
        'gu'
    );
    let cleaned = text;
    let prev;
    do {
        prev = cleaned;
        cleaned = cleaned.replace(splitName, '$1$2');
    } while (cleaned !== prev);

    // Step 2: the boundary must not be any word character, including
    // combining marks, so a name can't be sliced after a matra.
    const midLineNamePrefix = new RegExp(
        `([^\\n${WORD_CHARS}])[\\s\\u2800]*(${NAME_PREFIX_SOURCE})`,
        'gu'
    );
    const withBreaks = cleaned.replace(midLineNamePrefix, '$1\n$2');

    // Step 3: each name-prefixed line stands alone; untagged lines get
    // appended to the previous line.
    const nameLineStart = new RegExp('^[\\s\\u2800]*' + NAME_PREFIX_SOURCE, 'u');
    const lines = withBreaks.split(/\r?\n/);
    const output = [];

    for (const line of lines) {
        const trimmed = trimBlank(line);
        if (!trimmed) continue;

        if (nameLineStart.test(trimmed)) {
            output.push(trimmed);
        } else if (output.length > 0) {
            output[output.length - 1] += ' ' + trimmed;
        } else {
            output.push(trimmed);
        }
    }

    return output.join('\n');
}


function setupMessageColorsObserver() {
    if (messageColorsObserver) {
        messageColorsObserver.disconnect();
        messageColorsObserver = null;
    }
    if (!extension_settings[extensionName].messageColorsEnabled) return;

    const { textColor, namesColor, quotesColor } = getCurrentColors();

    messageColorsObserver = new MutationObserver(mutations => {
        mutations.forEach(mutation => {
            mutation.addedNodes.forEach(node => {
                if (!(node instanceof HTMLElement)) return;
                const targets = node.matches?.('.mes_text p') ? [node] : node.querySelectorAll?.('.mes_text p');
                if (!targets) return;
                targets.forEach(p => {
                    const $p = $(p);

                    // Guard against mutation loop
                    if (p.getAttribute('data-sillykai-colored')) return;
                    p.setAttribute('data-sillykai-colored', 'true');

                    $p.css('color', textColor).attr('data-sillykai-styled', 'true');
                    $p.find('q').css('color', quotesColor).attr('data-sillykai-quote', 'true');

                    let html = p.innerHTML;
                    html = applyNameColoring(html, namesColor);
                    p.innerHTML = html;
                });
            });
        });
    });

    messageColorsObserver.observe(document.body, {
        childList: true,
        subtree: true
    });
}

function applyMessageColorsToExistingMessages() {
    if (!extension_settings[extensionName].messageColorsEnabled) {
        return;
    }

    const { textColor, namesColor, quotesColor } = getCurrentColors();
    const paragraphs = $('.mes_text p');

    paragraphs.each(function() {
        const $p = $(this);
        const pElem = this;

        pElem.setAttribute('data-sillykai-colored', 'true');
        $p.css('color', textColor).attr('data-sillykai-styled', 'true');
        $p.find('q').css('color', quotesColor).attr('data-sillykai-quote', 'true');

        let html = $p.html();
        const originalHtml = html;
        html = applyNameColoring(html, namesColor);

        if (html !== originalHtml) {
            $p.html(html);
        }
    });
}

function removeMessageColorsFromExistingMessages() {
    $('.mes_text p[data-sillykai-styled]').each(function() {
        const $p = $(this);

        $p.find('span[data-sillykai-name]').each(function() {
            const $el = $(this);
            $el.replaceWith($el.html());
        });

        $p.find('q[data-sillykai-quote]').removeAttr('data-sillykai-quote').removeAttr('style');
        $p.removeAttr('data-sillykai-styled').removeAttr('data-sillykai-colored').removeAttr('style');
    });
}

function applyNameColoring(html, namesColor) {
    // Leading blanks (U+0020 or U+2800) stay outside the name span.
    html = html.replace(/^([\s\u2800]*)([^:<>"]+)(:)/i, `$1<span data-sillykai-name="true" style="color: ${namesColor};">$2$3</span>`);
    html = html.replace(/(<br\s*\/?>)([\s\u2800]*)([^:<>"]+)(:)/gi, `$1$2<span data-sillykai-name="true" style="color: ${namesColor};">$3$4</span>`);
    return html;
}

function getCurrentColors() {
    return {
        textColor: extension_settings[extensionName].messageTextColor || '#ffffff',
        namesColor: extension_settings[extensionName].messageNamesColor || '#CFCFC5',
        quotesColor: extension_settings[extensionName].messageQuotesColor || '#87CEEB'
    };
}

async function loadSettings() {
    extension_settings[extensionName] = extension_settings[extensionName] || {};

    if (Object.keys(extension_settings[extensionName]).length === 0) {
        Object.assign(extension_settings[extensionName], defaultSettings);
    }

    await waitForElement('#autoquote-toggle');
    await waitForElement('#asterisk-toggle');
    await waitForElement('#message-colors-toggle');
    await waitForElement('#postprocessing-toggle');
    await waitForElement('#message-text-color');
    await waitForElement('#message-names-color');
    await waitForElement('#message-quotes-color');

    if (typeof extension_settings[extensionName].asteriskEnabled === 'undefined') {
        extension_settings[extensionName].asteriskEnabled = $('#asterisk-toggle').is(':checked');
    }
    if (typeof extension_settings[extensionName].fixNewlinesEnabled === 'undefined') {
        extension_settings[extensionName].fixNewlinesEnabled = false;
    }
    if (typeof extension_settings[extensionName].messageColorsEnabled === 'undefined') {
        extension_settings[extensionName].messageColorsEnabled = $('#message-colors-toggle').is(':checked');
    }
    if (typeof extension_settings[extensionName].messageTextColor === 'undefined') {
        extension_settings[extensionName].messageTextColor = '#ffffff';
    }
    if (typeof extension_settings[extensionName].messageNamesColor === 'undefined') {
        extension_settings[extensionName].messageNamesColor = '#CFCFC5';
    }
    if (typeof extension_settings[extensionName].messageQuotesColor === 'undefined') {
        extension_settings[extensionName].messageQuotesColor = '#87CEEB';
    }
    if (typeof extension_settings[extensionName].postProcessingEnabled === 'undefined') {
        extension_settings[extensionName].postProcessingEnabled = $('#postprocessing-toggle').is(':checked');
    }
    if (typeof extension_settings[extensionName].removeThoughtsOpen === 'undefined') {
        extension_settings[extensionName].removeThoughtsOpen = '<think>';
    }
    if (typeof extension_settings[extensionName].removeThoughtsClose === 'undefined') {
        extension_settings[extensionName].removeThoughtsClose = '</think>';
    }

    $('#autoquote-toggle').prop('checked', extension_settings[extensionName].enabled);
    $('#asterisk-toggle').prop('checked', extension_settings[extensionName].asteriskEnabled);
    $('#message-colors-toggle').prop('checked', extension_settings[extensionName].messageColorsEnabled);
    $('#postprocessing-toggle').prop('checked', extension_settings[extensionName].postProcessingEnabled);

    await new Promise(resolve => setTimeout(resolve, 200));

    setupColorPicker('message-text-color', 'messageTextColor', () => {
        if (extension_settings[extensionName].messageColorsEnabled) {
            applyMessageColorsToExistingMessages();
        }
    });

    setupColorPicker('message-names-color', 'messageNamesColor', () => {
        if (extension_settings[extensionName].messageColorsEnabled) {
            applyMessageColorsToExistingMessages();
        }
    });

    setupColorPicker('message-quotes-color', 'messageQuotesColor', () => {
        if (extension_settings[extensionName].messageColorsEnabled) {
            applyMessageColorsToExistingMessages();
        }
    });

    $('#autoquote-toggle').on('change', function () {
        const isEnabled = $(this).is(':checked');
        extension_settings[extensionName].enabled = isEnabled;
        toastr.info(`AutoQuote ${isEnabled ? "enabled" : "disabled"}`);
    });

    $('#asterisk-toggle').on('change', function () {
        const isEnabled = $(this).is(':checked');
        extension_settings[extensionName].asteriskEnabled = isEnabled;
    });

    $('#message-colors-toggle').on('change', function () {
        const isEnabled = $(this).is(':checked');
        extension_settings[extensionName].messageColorsEnabled = isEnabled;

        if (isEnabled) {
            applyMessageColorsToExistingMessages();
            setupMessageColorsObserver();
        } else {
            removeMessageColorsFromExistingMessages();
            if (messageColorsObserver) {
                messageColorsObserver.disconnect();
                messageColorsObserver = null;
            }
        }
    });

    $('#postprocessing-toggle').on('change', function () {
        const isEnabled = $(this).is(':checked');
        extension_settings[extensionName].postProcessingEnabled = isEnabled;
        saveSettingsDebounced();
    });

    if ($('#remove-thoughts-toggle').length) {
        if (typeof extension_settings[extensionName].removeThoughtsEnabled === 'undefined') {
            extension_settings[extensionName].removeThoughtsEnabled = $('#remove-thoughts-toggle').is(':checked');
        }
        $('#remove-thoughts-toggle').prop('checked', extension_settings[extensionName].removeThoughtsEnabled);
        $('#remove-thoughts-toggle').on('change', function () {
            extension_settings[extensionName].removeThoughtsEnabled = $(this).is(':checked');
            saveSettingsDebounced();
        });
    }
	
    if ($('#remove-thoughts-open').length) {
        $('#remove-thoughts-open').val(extension_settings[extensionName].removeThoughtsOpen);
        $('#remove-thoughts-open').on('input change', function () {
            extension_settings[extensionName].removeThoughtsOpen = $(this).val();
            saveSettingsDebounced();
        });
    }

    if ($('#remove-thoughts-close').length) {
        $('#remove-thoughts-close').val(extension_settings[extensionName].removeThoughtsClose);
        $('#remove-thoughts-close').on('input change', function () {
            extension_settings[extensionName].removeThoughtsClose = $(this).val();
            saveSettingsDebounced();
        });
    }

    if ($('#remove-characters-toggle').length) {
        if (typeof extension_settings[extensionName].removeCharactersEnabled === 'undefined') {
            extension_settings[extensionName].removeCharactersEnabled = $('#remove-characters-toggle').is(':checked');
        }
        $('#remove-characters-toggle').prop('checked', extension_settings[extensionName].removeCharactersEnabled);
        $('#remove-characters-toggle').on('change', function () {
            extension_settings[extensionName].removeCharactersEnabled = $(this).is(':checked');
            saveSettingsDebounced();
        });
    }

    if ($('#remove-characters-chars').length) {
        if (typeof extension_settings[extensionName].removeCharactersChars === 'undefined') {
            extension_settings[extensionName].removeCharactersChars = $('#remove-characters-chars').val() || '';
        }
        $('#remove-characters-chars').val(extension_settings[extensionName].removeCharactersChars);
        $('#remove-characters-chars').on('input change', function () {
            extension_settings[extensionName].removeCharactersChars = $(this).val();
            saveSettingsDebounced();
        });
    }

    if ($('#remove-newlines-toggle').length) {
        $('#remove-newlines-toggle').prop(
            'checked',
            extension_settings[extensionName].fixNewlinesEnabled
        );

        $('#remove-newlines-toggle').on('change', function () {
            extension_settings[extensionName].fixNewlinesEnabled = $(this).is(':checked');
            saveSettingsDebounced();
        });
    }
	
	if ($('#exclude-bracket-toggle').length) {
        $('#exclude-bracket-toggle').prop(
            'checked',
            !!extension_settings[extensionName].excludeBracketEnabled
        );
        $('#exclude-bracket-toggle').on('change', function () {
            extension_settings[extensionName].excludeBracketEnabled = $(this).is(':checked');
            saveSettingsDebounced();
        });
    }

    if ($('#mid-chat-swipe-toggle').length) {
        if (typeof extension_settings[extensionName].midChatSwipeEnabled === 'undefined') {
            extension_settings[extensionName].midChatSwipeEnabled = true;
        }
        $('#mid-chat-swipe-toggle').prop('checked', !!extension_settings[extensionName].midChatSwipeEnabled);
        $('#mid-chat-swipe-toggle').on('change', function () {
            extension_settings[extensionName].midChatSwipeEnabled = $(this).is(':checked');
            saveSettingsDebounced();
            applyMidChatSwipeState();
        });
    }
}

function setupColorPicker(id, settingKey, onChangeCallback) {
    const colorPicker = document.getElementById(id);
    if (colorPicker) {
        colorPicker.color = extension_settings[extensionName][settingKey];

        let colorChangeTimeout;
        colorPicker.addEventListener('change', (evt) => {
            clearTimeout(colorChangeTimeout);
            colorChangeTimeout = setTimeout(() => {
                const color = evt.detail.hex;
                extension_settings[extensionName][settingKey] = color;
                onChangeCallback();
            }, 50);
        });
    }
}

function waitForElement(selector) {
    return new Promise((resolve) => {
        if ($(selector).length > 0) {
            resolve();
            return;
        }

        const observer = new MutationObserver(() => {
            if ($(selector).length > 0) {
                observer.disconnect();
                resolve();
            }
        });

        observer.observe(document.body, {
            childList: true,
            subtree: true
        });
    });
}

// ============================================================================
// Mid-Chat Swipe
// ============================================================================

let midChatSwipeInProgress = false;

function isMidChatMessageSwipeable(mesId, message, chat) {
    if (!message || !Array.isArray(chat)) return false;
    if (mesId < 0 || mesId >= chat.length - 1) return false;
    if (message.is_user || message.is_system) return false;
    if (message?.extra?.isSmallSys) return false;
    if (message?.extra?.swipeable === false) return false;
    return true;
}

function clearMidChatMessageData(message) {
    if (message?.extra && typeof message.extra === 'object') {
        delete message.extra.memory;
        delete message.extra.display_text;
        delete message.extra.media;
        delete message.extra.inline_image;
        delete message.extra.files;
        delete message.extra.fileLength;
        delete message.extra.generationType;
        delete message.extra.negative;
        delete message.extra.title;
        delete message.extra.append_title;
    }
    if (message) {
        delete message.gen_started;
        delete message.gen_finished;
    }
}

function applyMidChatSwipeState() {
    const enabled = !!extension_settings[extensionName]?.midChatSwipeEnabled;
    document.body.classList.toggle('sillykai-mid-chat-swipe', enabled);
    refreshMidChatSwipeUI();
}

function refreshMidChatSwipeUI() {
    const enabled = !!extension_settings[extensionName]?.midChatSwipeEnabled;
    const chatEl = $('#chat');
    if (!chatEl.length) return;

    const messageElements = chatEl.children('.mes[mesid]');
    if (!enabled) {
        messageElements.removeClass('sillykai-mid-swipeable sillykai-has-swipes sillykai-last-swipe');
        return;
    }

    const ctx = getContext();
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || chat.length === 0) return;

    messageElements.each((_, div) => {
        const mesId = Number(div.getAttribute('mesid'));
        const message = chat[mesId];
        const swipeable = isMidChatMessageSwipeable(mesId, message, chat);

        div.classList.toggle('sillykai-mid-swipeable', swipeable);
        if (!swipeable) {
            div.classList.remove('sillykai-has-swipes', 'sillykai-last-swipe');
            return;
        }

        const swipesLen = Array.isArray(message.swipes) ? message.swipes.length : 1;
        const swipeId = Number(message.swipe_id ?? 0);
        const hasSwipes = swipesLen > 1;
        const isLastSwipe = swipeId >= swipesLen - 1;

        div.classList.toggle('sillykai-has-swipes', hasSwipes);
        div.classList.toggle('sillykai-last-swipe', isLastSwipe);

        const counterEl = div.querySelector('.swipes-counter');
        if (counterEl) {
            counterEl.hidden = false;
            counterEl.textContent = `${swipeId + 1}/${swipesLen}`;
        }
    });
}

async function performMidChatSwipe(mesId, direction) {
    if (midChatSwipeInProgress) return;

    const ctx = getContext();
    const chat = ctx?.chat;
    if (!Array.isArray(chat) || !isMidChatMessageSwipeable(mesId, chat[mesId], chat)) {
        return;
    }

    // Prevent swiping while a generation is already running
    if ($('#mes_stop').is(':visible') || document.body.dataset.swiping === 'true') {
        toastr.warning('Cannot swipe while generating. Stop the request and try again.', 'Swipe aborted');
        return;
    }

    midChatSwipeInProgress = true;
    try {
        cancelDebouncedChatSave();

        const message = chat[mesId];
        if (ensureSwipes(message)) {
            syncMesToSwipe(mesId);
        } else {
            syncMesToSwipe(mesId);
        }

        const originalSwipeId = Number(message.swipe_id ?? 0);
        const swipesLen = Array.isArray(message.swipes) ? message.swipes.length : 1;

        if (direction === 'left') {
            if (swipesLen <= 1) return;
            const newSwipeId = originalSwipeId - 1 < 0 ? swipesLen - 1 : originalSwipeId - 1;
            await switchMidChatSwipeInPlace(mesId, newSwipeId, originalSwipeId);
            return;
        }

        // direction === 'right'
        const newSwipeId = originalSwipeId + 1;
        if (newSwipeId < swipesLen) {
            await switchMidChatSwipeInPlace(mesId, newSwipeId, originalSwipeId);
            return;
        }

        // Overswipe right: generate a new swipe as if mesId were the last message
        await generateMidChatSwipeInPlace(mesId, newSwipeId, originalSwipeId);
    } catch (err) {
        console.error('[SillyKai] Mid-chat swipe error:', err);
        toastr.error('Mid-chat swipe failed. See console for details.');
    } finally {
        midChatSwipeInProgress = false;
        refreshMidChatSwipeUI();
    }
}

async function switchMidChatSwipeInPlace(mesId, newSwipeId, originalSwipeId) {
    const ctx = getContext();
    const chat = ctx.chat;

    chat[mesId].swipe_id = newSwipeId;
    clearMidChatMessageData(chat[mesId]);

    if (syncSwipeToMes(mesId, newSwipeId) === false) {
        chat[mesId].swipe_id = originalSwipeId;
        syncSwipeToMes(mesId, originalSwipeId);
        toastr.error(`Failed to switch swipe on message #${mesId}.`);
        return;
    }

    addOneMessage(chat[mesId], { type: 'swipe', forceId: mesId, scroll: false, showSwipes: false });
    await updateSwipeCounter(mesId);
    await eventSource.emit(event_types.MESSAGE_SWIPED, mesId);
    saveChatDebounced();
}

async function generateMidChatSwipeInPlace(mesId, newSwipeId, originalSwipeId) {
    const ctx = getContext();
    const chat = ctx.chat;
    const chatEl = $('#chat');
    const thisMesDiv = chatEl.children(`.mes[mesid="${mesId}"]`);
    if (!thisMesDiv.length) return;

    // Prepare the target message for a new swipe
    chat[mesId].swipe_id = newSwipeId;
    clearMidChatMessageData(chat[mesId]);

    thisMesDiv.find('.mes_text').html('...');
    thisMesDiv.find('.mes_timer').html('');
    thisMesDiv.find('.tokenCounterDisplay').text('');
    await updateSwipeCounter(mesId);

    // Temporarily splice tail messages out of chat[] so Generate('swipe'), World Info,
    // Author's Note, and streaming treat mesId as the last message, while keeping
    // their DOM nodes visible and slightly dimmed.
    const savedTailMessages = chat.splice(mesId + 1);
    const $tailElements = chatEl.children('.mes[mesid]').filter((_, el) => Number(el.getAttribute('mesid')) > mesId);
    const $prevLastMes = chatEl.children('.mes.last_mes');

    $tailElements.addClass('sillykai-mid-swipe-dimmed');
    $prevLastMes.removeClass('last_mes');
    thisMesDiv.addClass('last_mes');
    document.body.dataset.swiping = 'true';

    try {
        await eventSource.emit(event_types.MESSAGE_SWIPED, mesId);
        await Generate('swipe');
    } finally {
        // Always restore the tail messages and DOM classes
        delete document.body.dataset.swiping;
        thisMesDiv.removeClass('last_mes');

        if (savedTailMessages.length > 0) {
            chat.push(...savedTailMessages);
        }
        $tailElements.removeClass('sillykai-mid-swipe-dimmed');
        chatEl.children('.mes[mesid]').last().addClass('last_mes');

        // If generation was cancelled or failed before creating the new swipe, revert cleanly
        const currentMsg = chat[mesId];
        const hasNewSwipe = Array.isArray(currentMsg?.swipes) &&
            newSwipeId < currentMsg.swipes.length &&
            typeof currentMsg.swipes[newSwipeId] === 'string' &&
            currentMsg.swipes[newSwipeId].length > 0;

        if (!hasNewSwipe && currentMsg) {
            currentMsg.swipe_id = originalSwipeId;
            syncSwipeToMes(mesId, originalSwipeId);
            addOneMessage(currentMsg, { type: 'swipe', forceId: mesId, scroll: false, showSwipes: false });
        }

        await updateSwipeCounter(mesId);
        refreshSwipeButtons();
        refreshMidChatSwipeUI();
        saveChatDebounced();
    }
}

function setupMidChatSwipe() {
    applyMidChatSwipeState();

    $(document).on('click', '.mes.sillykai-mid-swipeable:not(.last_mes) .swipe_left', async function (e) {
        e.preventDefault();
        e.stopPropagation();
        const mesId = Number($(this).closest('.mes').attr('mesid'));
        if (!Number.isNaN(mesId)) {
            await performMidChatSwipe(mesId, 'left');
        }
    });

    $(document).on('click', '.mes.sillykai-mid-swipeable:not(.last_mes) .swipe_right', async function (e) {
        e.preventDefault();
        e.stopPropagation();
        const mesId = Number($(this).closest('.mes').attr('mesid'));
        if (!Number.isNaN(mesId)) {
            await performMidChatSwipe(mesId, 'right');
        }
    });

    const eventsToWatch = [
        'CHAT_CHANGED',
        'MESSAGE_RECEIVED',
        'MESSAGE_SENT',
        'MESSAGE_DELETED',
        'MESSAGE_SWIPED',
        'CHARACTER_MESSAGE_RENDERED',
        'MORE_MESSAGES_LOADED',
        'GENERATION_ENDED',
        'GENERATION_STOPPED',
    ];

    for (const evtName of eventsToWatch) {
        const evt = event_types?.[evtName];
        if (evt) {
            eventSource.on(evt, () => {
                // Defer slightly so SillyTavern's own refreshSwipeButtons() finishes first
                setTimeout(refreshMidChatSwipeUI, 0);
            });
        }
    }
}