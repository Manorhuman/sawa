let activeController;
let keepAliveInterval;
let activeTesseractWorker = null; // Keep a reference to the active worker

// --- SETUP ---

// Create context menus when the extension is installed
chrome.runtime.onInstalled.addListener(() => {
    chrome.contextMenus.create({ id: "summarize-page", title: "Summarize page", contexts: ["page"] });
    chrome.contextMenus.create({ id: "summarize-selection", title: "Summarize selection", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "translate-selection", title: "AI Translation", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "custom-prompt-selection", title: "Run custom prompt on selection", contexts: ["selection"] });
});

// --- EVENT LISTENERS ---

// Listen for clicks on context menu items
chrome.contextMenus.onClicked.addListener((info) => {
    if (activeController) return;
    handleAction(info.menuItemId, info.selectionText);
});

// Listen for messages from the popup or injected scripts
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "takeScreenshot") {
        handleScreenshot(request.area, sendResponse);
        return true; // Keep message channel open for async response
    }

    if (request.action === "checkVlm") {
        callVLM(request.modelId, "Is this an image?")
            .then(response => sendResponse(response))
            .catch(error => sendResponse({ success: false, error: error.message }));
        return true; // Keep message channel open for async response
    }

    // If the request is to cancel, and there's an active action, cancel it.
    if (request.action === "cancelAction") {
        if (activeController) {
            activeController.abort();
            // Terminate the Tesseract worker if it's running
            if (activeTesseractWorker) {
                activeTesseractWorker.terminate();
                activeTesseractWorker = null;
            }
            // Forcefully remove the screenshot overlay if it exists
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                if (tabs[0]) {
                    chrome.scripting.executeScript({
                        target: { tabId: tabs[0].id },
                        func: () => {
                            const overlay = document.getElementById('ocr-screenshot-overlay');
                            if (overlay) overlay.remove();
                        },
                    });
                }
            });
            // Reset the state to make the UI responsive again
            updateState({ text: "Operation was cancelled.", status: "cleared" });
            activeController = null;
        }
        return; // Stop further processing for a cancel action.
    }

    // Allow runImagePrompt to proceed even if an action is "active"
    if (activeController && request.action !== 'runImagePrompt') {
        return;
    }

    // If no action is running, handle the new request.
    handleAction(request.action, request);
});

// --- ACTION HANDLER ---

// A single function to start any action
function handleAction(action, request) {
    // Don't create a new controller if we are continuing an image prompt
    if (action !== 'runImagePrompt') {
        activeController = new AbortController();
    }
    const signal = activeController.signal;
    const text = typeof request === 'string' ? request : request?.text;

    switch (action) {
        case "summarizePage":
        case "summarize-page":
            startSummarization(signal);
            break;
        case "summarize-selection":
            startSummarization(signal, text);
            break;
        case "translateSelection":
        case "translate-selection":
            startTranslation(signal, text);
            break;
        case "composeEmail":
            startEmailComposition(signal, text);
            break;
        case "startOcrProcess":
            startOcrAndSummarize(signal);
            break;
        case "startImagePrompt":
            startImageCaptureForPrompt(signal);
            break;
        case "runImagePrompt":
            runImagePromptWithVLM(signal, request.prompt, request.imageData);
            break;
        case "summarizeYouTube":
            startYouTubeSummarization(signal);
            break;
        case "runCustomPrompt":
            startCustomPrompt(signal, text);
            break;
        case "custom-prompt-selection":
            startCustomPrompt(signal, null, text);
            break;
    }
}

// --- CORE LOGIC ---

function updateState(state) {
    chrome.storage.local.set({ activeState: state });
}

function startSummarization(signal, text = null) {
    const timeoutId = setTimeout(() => activeController?.abort(), 120000);
    keepAliveInterval = setInterval(() => chrome.runtime.getPlatformInfo(() => { }), 25000);
    updateState({ text: "Summarizing...", status: "loading" });

    const contentPromise = text ? Promise.resolve({ text }) : getPageContent(true);

    contentPromise
        .then(pageData => {
            if (!pageData.text) throw new Error(pageData.message);
            return summarizeWithLLM(pageData.text, signal);
        })
        .then(summary => updateState({ text: summary, status: "complete" }))
        .catch(error => updateState({ text: error.message, status: "error" }))
        .finally(() => {
            clearTimeout(timeoutId);
            clearInterval(keepAliveInterval);
            activeController = null;
        });
}

function startTranslation(signal, text = null) {
    const timeoutId = setTimeout(() => activeController?.abort(), 120000);
    keepAliveInterval = setInterval(() => chrome.runtime.getPlatformInfo(() => { }), 25000);
    updateState({ text: "Translating...", status: "loading" });

    const contentPromise = text ? Promise.resolve({ text }) : getPageContent(false, true);

    contentPromise
        .then(pageData => {
            if (!pageData.text) throw new Error(pageData.message);
            if (pageData.text.length > 1000) throw new Error("Selected text is too long (max 1000 characters).");
            return translateWithLLM(pageData.text, signal);
        })
        .then(translation => updateState({ text: translation, status: "complete" }))
        .catch(error => updateState({ text: error.message, status: "error" }))
        .finally(() => {
            clearTimeout(timeoutId);
            clearInterval(keepAliveInterval);
            activeController = null;
        });
}

function startEmailComposition(signal, text = null) {
    const timeoutId = setTimeout(() => activeController?.abort(), 120000);
    keepAliveInterval = setInterval(() => chrome.runtime.getPlatformInfo(() => { }), 25000);
    updateState({ text: "Composing email...", status: "loading" });

    const contentPromise = text ? Promise.resolve({ text }) : getPageContent(false, true);

    contentPromise
        .then(pageData => {
            if (!pageData.text) throw new Error("Please select the text to reply to.");
            return composeEmailWithLLM(pageData.text, signal);
        })
        .then(emailResponse => updateState({ text: emailResponse, status: "complete" }))
        .catch(error => updateState({ text: error.message, status: "error" }))
        .finally(() => {
            clearTimeout(timeoutId);
            clearInterval(keepAliveInterval);
            activeController = null;
        });
}

function startCustomPrompt(signal, prompt, pageContent = null) {
    const timeoutId = setTimeout(() => activeController?.abort(), 120000);
    keepAliveInterval = setInterval(() => chrome.runtime.getPlatformInfo(() => { }), 25000);
    updateState({ text: "Executing prompt...", status: "loading" });

    const contentPromise = pageContent ? Promise.resolve({ text: pageContent }) : getPageContent(true);

    contentPromise
        .then(pageData => {
            if (!pageData.text) {
                throw new Error("No text was selected or found on the page to run the prompt on.");
            }
            // Combine the user's prompt with the page content.
            const finalPrompt = `${prompt}\n\n---\n\n${pageData.text}`;
            return runCustomPromptWithLLM(finalPrompt, signal);
        })
        .then(result => updateState({ text: result, status: "complete" }))
        .catch(error => updateState({ text: error.message, status: "error" }))
        .finally(() => {
            clearTimeout(timeoutId);
            clearInterval(keepAliveInterval);
            activeController = null;
        });
}

async function startOcrAndSummarize(signal) {
    const timeoutId = setTimeout(() => activeController?.abort(), 120000);
    keepAliveInterval = setInterval(() => chrome.runtime.getPlatformInfo(() => { }), 25000);
    updateState({ text: "Select an area of the screen to capture...", status: "loading" });

    try {
        const { settings } = await chrome.storage.local.get('settings');
        const ocrLang = settings?.ocrLanguage || 'eng';

        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const [injectionResult] = await chrome.scripting.executeScript({
            target: { tabId: tabs[0].id },
            func: captureScreenArea,
        });

        if (signal.aborted) throw new Error("Operation was cancelled.");
        if (!injectionResult || !injectionResult.result) throw new Error("No image was captured.");

        const imageDataUrl = injectionResult.result;
        updateState({ text: "Image captured. Recognizing text...", status: "loading" });

        activeTesseractWorker = await Tesseract.createWorker(ocrLang, 1, {
            workerPath: chrome.runtime.getURL('lib/tesseract/worker.min.js'),
            langPath: chrome.runtime.getURL('lib/tesseract/'),
            corePath: chrome.runtime.getURL('lib/tesseract/tesseract-core.wasm.js'),
            workerBlobURL: false,
            logger: m => {
                if (m.status === 'recognizing text') {
                    updateState({ text: `Recognizing [${ocrLang}]... ${Math.floor(m.progress * 100)}%`, status: 'loading' });
                }
            }
        });

        const { data: { text } } = await activeTesseractWorker.recognize(imageDataUrl);
        await activeTesseractWorker.terminate();

        if (!text) throw new Error("OCR could not recognize any text.");
        updateState({ text: text, status: "complete" });

    } catch (error) {
        const errorMessage = error.name === 'AbortError' ? "Operation was cancelled." : (error.message || String(error));
        updateState({ text: `Error: ${errorMessage}`, status: "error" });
    } finally {
        clearTimeout(timeoutId);
        clearInterval(keepAliveInterval);
        activeTesseractWorker = null; // Clear the worker reference
        activeController = null;
    }
}

async function startImageCaptureForPrompt(signal) {
    const timeoutId = setTimeout(() => activeController?.abort(), 120000);
    keepAliveInterval = setInterval(() => chrome.runtime.getPlatformInfo(() => { }), 25000);

    try {
        const { settings } = await chrome.storage.local.get('settings');
        if (!settings?.selectedVlm) {
            throw new Error("No Vision Language Model selected. Please select one in Settings.");
        }

        updateState({ text: "Select area with an image to analyze", status: "loading" });

        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const [injectionResult] = await chrome.scripting.executeScript({
            target: { tabId: tabs[0].id },
            func: captureScreenArea,
        });

        if (signal.aborted) throw new Error("Operation was cancelled.");
        if (!injectionResult || !injectionResult.result) {
            activeController = null; // Reset controller if no image was captured
            updateState({ text: "Image capture cancelled or failed.", status: "cleared" });
            return;
        }

        const imageData = injectionResult.result;
        // This special state tells the popup to enter prompt mode and passes the image data
        updateState({
            text: "Enter prompt to analyze the image",
            status: "image_captured",
            imageData: imageData
        });

    } catch (error) {
        const errorMessage = error.name === 'AbortError' ? "Operation was cancelled." : (error.message || String(error));
        updateState({ text: `Error: ${errorMessage}`, status: "error" });
        activeController = null;
    } finally {
        clearTimeout(timeoutId);
        clearInterval(keepAliveInterval);
        // Don't reset activeController here, as the next step is user input
    }
}

async function runImagePromptWithVLM(signal, prompt, imageData) {
    const timeoutId = setTimeout(() => activeController?.abort(), 120000);
    keepAliveInterval = setInterval(() => chrome.runtime.getPlatformInfo(() => { }), 25000);
    updateState({ text: "Analyzing Image...", status: "loading" });

    try {
        const { settings } = await chrome.storage.local.get('settings');
        const vlmId = settings?.selectedVlm;
        if (!vlmId) {
            throw new Error("No Vision Language Model selected. Please select one in Settings.");
        }
        if (!imageData) {
            throw new Error("Image data not found. Please capture an image again.");
        }

        const result = await callVLM(vlmId, prompt, imageData, signal);

        if (result.success) {
            updateState({ text: result.content, status: "complete" });
        } else {
            throw new Error(result.error);
        }
    } catch (error) {
        const errorMessage = error.name === 'AbortError' ? "Image analysis was cancelled or timed out." : (error.message || String(error));
        updateState({ text: `Error: ${errorMessage}`, status: "error" });
    } finally {
        clearTimeout(timeoutId);
        clearInterval(keepAliveInterval);
        activeController = null;
    }
}


function startYouTubeSummarization(signal) {
    const timeoutId = setTimeout(() => activeController?.abort(), 800000);
    keepAliveInterval = setInterval(() => chrome.runtime.getPlatformInfo(() => { }), 25000);
    updateState({ text: "Fetching YouTube transcript...", status: "loading" });

    openAndGetYouTubeTranscript(signal)
        .then(transcript => {
            if (!transcript) throw new Error("Could not retrieve a transcript for this YouTube video. The video might not have captions, or they might be disabled.");
            updateState({ text: "Summarizing video...", status: "loading" });
            return summarizeWithLLM(transcript, signal);
        })
        .then(summary => updateState({ text: summary, status: "complete" }))
        .catch(error => updateState({ text: error.message, status: "error" }))
        .finally(() => {
            clearTimeout(timeoutId);
            clearInterval(keepAliveInterval);
            activeController = null;
        });
}

// --- HELPER FUNCTIONS ---
function openAndGetYouTubeTranscript(signal) {
    return new Promise((resolve, reject) => {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            const activeTab = tabs?.[0];
            if (!activeTab?.id || !activeTab.url?.includes('youtube.com/watch')) {
                return reject(new Error("This feature only works on YouTube video pages."));
            }

            // Execute the script to open the transcript and then extract it
            chrome.scripting.executeScript({
                target: { tabId: activeTab.id },
                func: async () => {
                    // --- Injected Function ---
                    const wait = (ms) => new Promise(res => setTimeout(res, ms));

                    // 1. Click the "more" button
                    const moreButton = document.querySelector('ytd-expander.ytd-video-secondary-info-renderer #expand');
                    if (moreButton) {
                        moreButton.click();
                        await wait(500); // Wait for the description to expand
                    }

                    // 2. Click the "Show transcript" button
                    const transcriptButton = Array.from(document.querySelectorAll('button')).find(btn => btn.ariaLabel === 'Show transcript');
                    if (transcriptButton) {
                        transcriptButton.click();
                        await wait(1000); // Wait for the transcript to load
                    } else {
                        // If the button isn't found, the transcript might already be open.
                        // We can proceed without error.
                    }

                    // 3. Extract the transcript text
                    const transcriptSegments = document.querySelectorAll('ytd-transcript-segment-renderer .segment-text');
                    if (transcriptSegments.length > 0) {
                        return Array.from(transcriptSegments).map(el => el.innerText).join(' ');
                    }
                    return null; // No transcript found
                }
            }, (results) => {
                if (signal.aborted) return reject(new Error("Operation was cancelled."));
                if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
                if (!results || results.length === 0 || !results[0].result) {
                    return resolve(null); // No transcript found, handled in the caller
                }
                resolve(results[0].result);
            });
        });
    });
}
function getPageContent(getFullPage, forTranslation = false) {
    return new Promise((resolve, reject) => {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            const activeTab = tabs?.[0];
            if (!activeTab?.id) return reject(new Error("Could not find an active tab."));

            // Inject the Readability library first, then our script to run it.
            chrome.scripting.executeScript({
                target: { tabId: activeTab.id, allFrames: true },
                files: ['lib/Readability.js']
            }).then(() => {
                chrome.scripting.executeScript({
                    target: { tabId: activeTab.id, allFrames: true },
                    func: getPageText,
                    args: [getFullPage]
                }, (results) => {
                    if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
                    resolve(processInjectionResults(results, forTranslation));
                });
            }).catch(err => reject(err));
        });
    });
}

function processInjectionResults(results, forTranslation) {
    if (!results || results.length === 0) return { text: null, message: "Failed to access page content." };
    const selection = results.find(r => r.result?.source === 'selection');
    if (selection?.result.text) return { text: selection.result.text };
    if (forTranslation) return { text: null, message: "Please select text to translate." };

    const fullPages = results.filter(r => r.result?.source === 'full_page' && r.result.text);
    if (fullPages.length > 0) {
        fullPages.sort((a, b) => b.result.text.length - a.result.text.length);
        return { text: fullPages[0].result.text };
    }
    return { text: null, message: "Could not find any text to summarize." };
}

function cleanModelOutput(text) {
    if (!text) return "";
    return text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<\/?think>/g, '').trim();
}

// --- CONTENT SCRIPTS (INJECTED FUNCTIONS) ---

function getPageText(shouldGetFullPage) {
    const selection = window.getSelection().toString().trim();
    if (selection) {
        return { text: selection, source: 'selection' };
    }
    if (!shouldGetFullPage) {
        return { text: null, source: 'selection' };
    }

    // Use Mozilla's Readability library
    try {
        const documentClone = document.cloneNode(true);
        const reader = new Readability(documentClone);
        const article = reader.parse();

        if (article && article.textContent) {
            return { text: article.textContent, source: 'full_page' };
        }
    } catch (e) {
        // Readability may fail on some pages, so we have a fallback.
        console.error("Readability failed: ", e);
    }

    // Fallback to the entire body's text if Readability fails
    return { text: document.body.innerText.trim(), source: 'full_page' };
}

function captureScreenArea() {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.id = 'ocr-screenshot-overlay'; // Give it an ID for easy removal
        Object.assign(overlay.style, {
            position: 'fixed', top: 0, left: 0, width: '100vw', height: '100vh',
            backgroundColor: 'rgba(0, 0, 0, 0.3)', cursor: 'crosshair', zIndex: '999999'
        });
        document.body.appendChild(overlay);

        const selectionBox = document.createElement('div');
        Object.assign(selectionBox.style, { border: '2px dashed #fff', position: 'absolute', display: 'none' });
        overlay.appendChild(selectionBox);

        let startX, startY;

        const onMouseDown = e => {
            startX = e.clientX;
            startY = e.clientY;
            Object.assign(selectionBox.style, {
                left: `${startX}px`, top: `${startY}px`,
                width: '0px', height: '0px', display: 'block'
            });
            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('mouseup', onMouseUp);
        };

        const onMouseMove = e => {
            const width = e.clientX - startX;
            const height = e.clientY - startY;
            Object.assign(selectionBox.style, {
                width: `${Math.abs(width)}px`, height: `${Math.abs(height)}px`,
                left: `${width > 0 ? startX : e.clientX}px`, top: `${height > 0 ? startY : e.clientY}px`
            });
        };

        const onMouseUp = () => {
            cleanup();
            const rect = {
                x: parseInt(selectionBox.style.left),
                y: parseInt(selectionBox.style.top),
                width: parseInt(selectionBox.style.width),
                height: parseInt(selectionBox.style.height),
                dpr: window.devicePixelRatio || 1
            };

            if (rect.width > 0 && rect.height > 0) {
                chrome.runtime.sendMessage({ action: "takeScreenshot", area: rect }, response => {
                    resolve(response?.error ? null : response.dataUrl);
                });
            } else {
                resolve(null);
            }
        };

        const cleanup = () => {
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);
            overlay.remove();
        };

        overlay.addEventListener('mousedown', onMouseDown);
    });
}


function handleScreenshot(area, sendResponse) {
    chrome.tabs.captureVisibleTab(null, { format: "png" }, (fullDataUrl) => {
        if (chrome.runtime.lastError) {
            sendResponse({ error: chrome.runtime.lastError.message });
            return;
        }
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            const dpr = area.dpr;

            canvas.width = area.width * dpr;
            canvas.height = area.height * dpr;
            const ctx = canvas.getContext('2d');

            ctx.drawImage(
                img,
                area.x * dpr,
                area.y * dpr,
                area.width * dpr,
                area.height * dpr,
                0, 0, canvas.width, canvas.height
            );
            sendResponse({ dataUrl: canvas.toDataURL('image/png') });
        };
        img.src = fullDataUrl;
    });
}

// --- API CALL FUNCTIONS ---

async function getApiConfig(modelOverride = null, forVlm = false) {
    const { settings } = await chrome.storage.local.get('settings');
    const serverType = settings?.serverType || 'lm-studio';
    let modelId;

    if (forVlm) {
        modelId = modelOverride || settings?.selectedVlm;
        if (!modelId) throw new Error("No Vision Language Model selected in settings.");
    } else {
        modelId = modelOverride || settings?.selectedModel;
        if (!modelId) throw new Error("No model selected in settings.");
    }

    const port = serverType === 'ollama' ? '11434' : '1234';
    const endpoint = serverType === 'ollama' ? 'generate' : 'chat/completions';
    const apiUrl = `http://127.0.0.1:${port}/${serverType === 'ollama' ? 'api/' : 'v1/'}${endpoint}`;

    return { modelId, serverType, apiUrl };
}

async function getLLMError(response) {
    try {
        const errorData = await response.json();
        if (errorData && typeof errorData.error === 'string') {
            const errorMsg = errorData.error.toLowerCase();
            if (errorMsg.includes("context") && errorMsg.includes("overflow")) {
                return "The model's context window is too small. Please provide a shorter text or increase the context window in LM Studio.";
            }
            return errorData.error; // Return the specific error from the API
        }
    } catch (e) {
        // Ignore JSON parsing errors
    }
    return `HTTP error! status: ${response.status}`;
}

async function callLLM(systemPrompt, userPrompt, signal) {
    const { modelId, serverType, apiUrl } = await getApiConfig();

    let requestBody;

    if (serverType === 'ollama') {
        // Ollama's native /api/generate endpoint format
        requestBody = {
            model: modelId,
            system: systemPrompt,
            prompt: userPrompt,
            stream: false
        };
    } else {
        // OpenAI-compatible endpoint (LM Studio)
        requestBody = {
            model: modelId,
            messages: [
                { role: "system", content: systemPrompt },
                { role: "user", content: userPrompt }
            ],
            temperature: 0.1,
            max_tokens: 1024
        };
    }

    const response = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        signal: signal
    });

    if (!response.ok) throw new Error(await getLLMError(response));
    const responseData = await response.json();

    // Extract content based on the API response structure
    if (serverType === 'ollama') {
        return cleanModelOutput(responseData.response || "No response was returned.");
    } else {
        return cleanModelOutput(responseData.choices?.[0]?.message?.content || "No response was returned.");
    }
}

async function callVLM(modelId, prompt, imageData, signal) {
    const { serverType, apiUrl } = await getApiConfig(modelId, true);
    // The compatibility check uses a tiny placeholder image.
    const base64Image = imageData
        ? imageData.split(',')[1]
        : "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQYGWNgYGD4DwABBAEAqXIB5QAAAABJRU5ErkJggg==";

    let requestBody;

    if (serverType === 'ollama') {
        requestBody = {
            model: modelId,
            prompt: prompt,
            images: [base64Image],
            stream: false
        };
    } else { // LM Studio
        requestBody = {
            model: modelId,
            messages: [{
                role: "user",
                content: [{
                    type: "text",
                    text: prompt
                }, {
                    type: "image_url",
                    image_url: {
                        "url": `data:image/png;base64,${base64Image}`
                    }
                }]
            }],
            // Use a small max_tokens for compatibility check, larger for actual analysis
            max_tokens: imageData ? 1000 : 8
        };
    }

    const response = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        signal: signal
    });

    if (!response.ok) {
        const errorMsg = await getLLMError(response);
        return { success: false, error: errorMsg };
    }

    const responseData = await response.json();
    const content = serverType === 'ollama'
        ? responseData.response
        : responseData.choices?.[0]?.message?.content;

    if (content) {
        return { success: true, content: cleanModelOutput(content) };
    } else {
        return { success: false, error: "Model is not vision-capable or returned an empty response." };
    }
}


async function summarizeWithLLM(text, signal) {
    const systemPrompt = "You are a multilingual summarization agent. You receive text from a web page or YouTube transcript in its original language. Your task is to generate a concise summary in the same language as the original text. Understand the structure of the text (introduction, main body, conclusion), identify the main topics that are covered and extract key ideas, arguments, and important data (e.g., dates, numbers, locations, events). If the content includes a list, table, or descriptive set, summarize the total count and main properties of the items. Completely ignore page headers, footers, ads, external link suggestions, pagination text like “Next Story,” and auto-loaded unrelated sections. The final summary must include information from the entire main content of the page only. Output must be in plain text using bullets separated by semicolons or dashes with no formatting, no commentary, no explanation, no reasoning. Output must not exceed 1300 characters. /no_think";
    const userPrompt = "Summarize as bullet points the following text in the same language:\n\n" + text;
    try {
        return await callLLM(systemPrompt, userPrompt, signal);
    } catch (error) {
        if (error.name === 'AbortError') throw new Error("Summarization was cancelled or timed out.");
        throw error;
    }
}

async function translateWithLLM(text, signal) {
    const systemPrompt = "You are a bi-directional translator for American English and Russian. Your sole function is to translate the provided text into the other language. Output only the translated text itself, with no commentary. /no_think";
    const userPrompt = "Translate the following text to the other language (if Russian, to English; if English, to Russian). Return only the translated text itself:\n\n" + text;
    try {
        const translation = await callLLM(systemPrompt, userPrompt, signal);
        if (translation.toLowerCase() === text.toLowerCase()) throw new Error("Translation failed: The model returned the original text.");
        return translation;
    } catch (error) {
        if (error.name === 'AbortError') throw new Error("Translation was cancelled or timed out.");
        throw error;
    }
}

async function composeEmailWithLLM(text, signal) {
    const systemPrompt = "You are an AI assistant that writes polite and professional email replies. You are given the full text of an email that includes a greeting, body, and sender's signature. Your job is to write a clear and concise response that directly addresses the key points or questions in the email. Always reply in the first person, as if you are the recipient of the email. Do not impersonate the sender or speak from their point of view. Your tone should be professional and respectful. Write the response in the same language as the original message. Return only the composed reply, without commentary, formatting, or tags. /no_think";
    const userPrompt = "Below is the email I received. Write a polite and professional reply addressing all key points:\n\n" + text;
    try {
        return await callLLM(systemPrompt, userPrompt, signal);
    } catch (error) {
        if (error.name === 'AbortError') throw new Error("Email composition was cancelled or timed out.");
        throw error;
    }
}

async function runCustomPromptWithLLM(prompt, signal) {
    const systemPrompt = "You are a helpful AI assistant. The user will provide a prompt and text to work on, separated by '---'. You must follow the instructions in the prompt, using the provided text as context. Output must be in plain text with no formatting, no commentary, no explanation, no reasoning. /no_think";
    try {
        return await callLLM(systemPrompt, prompt, signal);
    } catch (error) {
        if (error.name === 'AbortError') throw new Error("Custom prompt was cancelled or timed out.");
        throw error;
    }
}