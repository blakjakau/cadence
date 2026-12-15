import { Block, Button, Icon } from "./elements.mjs"
import DiffHandler from "./tools/diff-handler.mjs"
import hljs from "./tools/highlightjs.mjs"
import workspaceClient from "./workspace-client.mjs"

export default class AIManagerMessageRenderer {
    constructor(aiManager) {
        this.aiManager = aiManager;
    }

    _escapeHtml(text) {
        if (!text) return "";
        return text
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#039;");
    }

    formatByteSize(bytes, short = false) {
        if (!bytes || bytes <= 0) return short ? "0B" : "0 bytes";
        if (bytes > 1000) {
            const kb = (bytes / 1024).toFixed(1);
            return short ? `${kb}KB` : `${kb} KB`;
        }
        return short ? `${bytes}B` : `${bytes.toLocaleString()} bytes`;
    }

    parseToolArgs(toolArgs) {
        if (!toolArgs) return {};
        const trimmed = toolArgs.trim();
        if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
            try {
                const parsedJson = JSON.parse(trimmed);
                if (parsedJson && typeof parsedJson === 'object') return parsedJson;
            } catch (_) {}
        }
        const args = {};
        const tagRegex = /<([a-zA-Z0-9_-]+)>([\s\S]*?)<\/\1>/g;
        let tagMatch;
        while ((tagMatch = tagRegex.exec(toolArgs)) !== null) {
            const key = tagMatch[1];
            let val = tagMatch[2];
            if (key !== 'search' && key !== 'replace' && key !== 'content' && key !== 'plan' && key !== 'tasks') {
                val = val.trim();
            }
            args[key] = val;
        }

        // Parse nested <edit> tags inside <edits> or standalone <edit> tags
        if (toolArgs.includes("<edit>") || toolArgs.includes("<edits>")) {
            const edits = [];
            const editRegex = /<edit>([\s\S]*?)<\/edit>/g;
            let editMatch;
            while ((editMatch = editRegex.exec(toolArgs)) !== null) {
                const editBlock = editMatch[1];
                const searchMatch = editBlock.match(/<search>([\s\S]*?)<\/search>/);
                const replaceMatch = editBlock.match(/<replace>([\s\S]*?)<\/replace>/);
                if (searchMatch || replaceMatch) {
                    edits.push({
                        search: searchMatch ? searchMatch[1] : "",
                        replace: replaceMatch ? replaceMatch[1] : ""
                    });
                }
            }
            // Check unclosed streaming edit tag
            const lastEditIdx = toolArgs.lastIndexOf("<edit>");
            if (lastEditIdx !== -1) {
                const afterLastEdit = toolArgs.substring(lastEditIdx + 6);
                if (!afterLastEdit.includes("</edit>")) {
                    const searchMatch = afterLastEdit.match(/<search>([\s\S]*?)(?:<\/search>|$)/);
                    const replaceMatch = afterLastEdit.match(/<replace>([\s\S]*?)(?:<\/replace>|$)/);
                    if (searchMatch || replaceMatch) {
                        edits.push({
                            search: searchMatch ? searchMatch[1] : "",
                            replace: replaceMatch ? replaceMatch[1] : ""
                        });
                    }
                }
            }
            if (edits.length > 0) {
                args.edits = edits;
            }
        }

        // Parse unclosed tags at the end of the streaming tool args
        const openTags = ['path', 'query', 'search', 'replace', 'content', 'plan', 'tasks', 'taskName', 'startLine', 'lineCount', 'startline', 'linecount', 'result', 'command', 'cwd', 'dir', 'url'];
        for (const tag of openTags) {
            if (args[tag] === undefined) {
                const tagStartStr = `<${tag}>`;
                const idx = toolArgs.lastIndexOf(tagStartStr);
                if (idx !== -1) {
                    const tagEndStr = `</${tag}>`;
                    const endIdx = toolArgs.indexOf(tagEndStr, idx + tagStartStr.length);
                    if (endIdx === -1) {
                        let val = toolArgs.substring(idx + tagStartStr.length);
                        if (tag !== 'search' && tag !== 'replace' && tag !== 'content' && tag !== 'plan' && tag !== 'tasks') {
                            val = val.trim();
                        }
                        args[tag] = val;
                    }
                }
            }
        }
        return args;
    }

    addCodeBlockButtons(responseBlock, messageObject = null, session = null) {
        // Source session this message belongs to (not necessarily the active tab).
        const srcSession = session || this.aiManager.activeSession;
        const preElements = responseBlock.querySelectorAll("pre")
        preElements.forEach((pre, index) => {
            if (pre.querySelector('.code-buttons')) {
                return;
            }

            const codeElement = pre.querySelector("code")
            const isDiff = codeElement && codeElement.classList.contains('language-diff');

            const buttonContainer = new Block()

            if (messageObject && !Array.isArray(messageObject.diffStatuses)) {
                messageObject.diffStatuses = [];
            }
            buttonContainer.classList.add("code-buttons")

            if (!isDiff) {
                const copyButton = new Button()
                copyButton.classList.add("code-button")
                copyButton.icon = "content_copy"
                copyButton.title = "Copy code"
                copyButton.on("click", () => {
                    const code = codeElement ? codeElement.innerText : pre.innerText;
                    navigator.clipboard.writeText(code)
                    copyButton.icon = "done"
                    setTimeout(() => {
                        copyButton.icon = "content_copy"
                    }, 1000)
                })
                buttonContainer.append(copyButton);

                const insertButton = new Button()
                insertButton.classList.add("code-button")
                insertButton.icon = "input"
                insertButton.title = "Insert into editor"
                insertButton.on("click", () => {
                    const code = codeElement ? codeElement.innerText : pre.innerText;
                    const event = new CustomEvent("insert-snippet", { detail: code })
                    window.dispatchEvent(event)
                    insertButton.icon = "done"
                    setTimeout(() => {
                        insertButton.icon = "input"
                    }, 1000)
                })
                buttonContainer.append(insertButton);
            }

            const expandCollapseButton = new Button();
            expandCollapseButton.classList.add("code-button", "expand-collapse-button");

            const codeContent = codeElement ? codeElement.innerText : pre.innerText;
            const lineCount = codeContent.split('\n').length;
            const codeLanguage = codeElement ? Array.from(codeElement.classList).find(cls => cls.startsWith('language-'))?.substring(9) : '';

            if (lineCount < 30) {
                pre.setAttribute("expanded", "");
                expandCollapseButton.style.display = "none";
            } else if (codeLanguage === "diff") {
                pre.setAttribute("expanded", "");
                expandCollapseButton.icon = "unfold_less";
                expandCollapseButton.title = "Collapse code block";
            } else {
                pre.setAttribute("collapsed", "");
                expandCollapseButton.icon = "unfold_more";
                expandCollapseButton.title = "Expand code block";
            }

            expandCollapseButton.on("click", () => {
                if (pre.hasAttribute("collapsed")) {
                    pre.removeAttribute("collapsed");
                    expandCollapseButton.icon = "unfold_more";
                    expandCollapseButton.title = "Expand code block";
                } else if (!pre.hasAttribute("expanded")) {
                    pre.setAttribute("expanded", "");
                    expandCollapseButton.icon = "unfold_less";
                    expandCollapseButton.title = "Collapse code block";
                } else {
                    pre.removeAttribute("expanded");
                    pre.setAttribute("collapsed", "");
                    expandCollapseButton.icon = "unfold_more";
                    expandCollapseButton.title = "Expand code block";
                }
            });
            buttonContainer.append(expandCollapseButton)

            if (isDiff) {
                const originalDiffString = codeElement.textContent;

                const highlightLang = this.inferLanguageFromDiff(originalDiffString);

                const renderedDiffHtml = DiffHandler.renderStateless(originalDiffString, 'html', highlightLang, hljs);
                const tempDiv = document.createElement('div');
                tempDiv.innerHTML = renderedDiffHtml;
                const newPreContent = tempDiv.querySelector('.diff-output')?.innerHTML || '';

                if (newPreContent) {
                    pre.innerHTML = newPreContent;
                    pre.classList.add('diff-output');
                    pre.dataset.originalDiffContent = originalDiffString;
                } else {
                    console.warn("DiffHandler.renderStateless returned unexpected output for diff block.");
                }

                const applyDiffButton = new Button();
                applyDiffButton.classList.add("code-button");

                if (messageObject && messageObject.diffStatuses && messageObject.diffStatuses[index]) {
                    applyDiffButton.icon = "done";
                    applyDiffButton.title = "Diff applied successfully!";

                    pre.removeAttribute("expanded");
                    pre.setAttribute("collapsed", "");
                    expandCollapseButton.icon = "unfold_more";
                    expandCollapseButton.title = "Expand code block";

                } else {
                    applyDiffButton.icon = "merge";
                    applyDiffButton.title = "Apply diff to file";
                }

                applyDiffButton.on("click", async () => {
                    const rawDiff = pre.dataset.originalDiffContent;
                    if (!rawDiff) {
                        alert("Error: Could not retrieve original diff content to apply.");
                        return;
                    }

                    const targetPathMatch = rawDiff.match(/^\+\+\+ b\/(.+)$/m) || rawDiff.match(/^\+\+\+ (.+)$/m);
                    if (!targetPathMatch || !targetPathMatch[1]) {
                        alert("Error: Could not determine target file path from diff header. Ensure the diff starts with '+++ b/filename'.");
                        return;
                    }
                    const targetPath = targetPathMatch[1];

                    let originalContentFromContext = null;
                    const normalizedTargetPath = targetPath.startsWith('/') ? targetPath.substring(1) : targetPath;

                    let exactMatch = null;
                    let partialMatches = [];

                    for (let i = srcSession.messages.length - 1; i >= 0; i--) {
                        const msg = srcSession.messages[i];
                        if (msg.type === "file_context" && msg.id) {
                            const normalizedMsgId = msg.id.startsWith('/') ? msg.id.substring(1) : msg.id;
                            if (normalizedMsgId === normalizedTargetPath) {
                                exactMatch = msg.content;
                                break;
                            }
                            if (normalizedMsgId.endsWith(normalizedTargetPath)) {
                                partialMatches.push(msg.content);
                            }
                        }
                    }

                    if (exactMatch) {
                        originalContentFromContext = exactMatch;
                    } else if (partialMatches.length > 0) {
                        originalContentFromContext = partialMatches[0];
                    }

                    if (!originalContentFromContext) {
                        alert(`Error: The original content for "${targetPath}" was not found in this chat session's context history. Cannot apply diff.`);
                        return;
                    }

                    let tabToUpdate = await this.aiManager.ai._getTabSessionByPath(targetPath);
                    if (!tabToUpdate && !targetPath.startsWith('/')) {
                        tabToUpdate = await this.aiManager.ai._getTabSessionByPath(`/${targetPath}`);
                    }

                    if (!tabToUpdate) {
                        alert(`Error: File "${targetPath}" is not currently open in the editor. Please open the file to apply the diff.`);
                        return;
                    }

                    const newFileContentFromDiff = DiffHandler.applyAIResponseDiff(originalContentFromContext, rawDiff);

                    if (newFileContentFromDiff === null) {
                        alert(`Failed to apply diff to "${targetPath}". There might be a content mismatch with the file as it was originally sent to AI. Please review the diff manually.`);
                        console.error("Diff application failed:", { originalContentFromContext, rawDiff });
                        applyDiffButton.classList.remove("diff-apply-success");
                        applyDiffButton.classList.add("diff-apply-failed");
                    } else {

                        const session = tabToUpdate.config.session;
                        const doc = session.getDocument();
                        const lastRow = doc.getLength() - 1;
                        const lastCol = doc.getLine(lastRow).length;
                        const fullRange = new window.ace.Range(0, 0, lastRow, lastCol);
                        session.replace(fullRange, newFileContentFromDiff);

                        applyDiffButton.classList.remove("diff-apply-failed");
                        applyDiffButton.classList.add("diff-apply-success");
                        applyDiffButton.icon = "done";
                        applyDiffButton.title = "Diff applied successfully!";
                        if (messageObject) {
                            messageObject.diffStatuses[index] = true;
                            if (srcSession) {
                                await workspaceClient.setSession(srcSession.id, srcSession);
                            }
                        }
                        this.aiManager.historyManager.addMessage({
                            type: "system_message",
                            content: `Diff successfully applied to **${targetPath}**. Remember to save the file.`,
                            timestamp: Date.now(),
                        }, false);
                    }
                });
                buttonContainer.append(applyDiffButton);
            }

            pre.prepend(buttonContainer)
        })
    }

    /**
     * Escapes faux XML tags (e.g. <thought>, <tool_call>, etc.) outside markdown code blocks and inline backticks
     * so they are rendered as plain visible text rather than swallowed or parsed as HTML nodes.
     * @param {string} text 
     * @returns {string}
     */
    escapeFauxTags(text) {
        if (!text || typeof text !== 'string') return text || "";
        if (!text.includes("<")) return text;

        const regex = /<\/?(?:thought|think|thinking|tool_call(?:\s+[^>]*)?|implementation_plan|task_list|complete_task)>|<\|channel\>thought|<channel\|>|<\|channel\|>/gi;

        let result = "";
        let i = 0;
        let inCodeBlock = false;
        let inInlineCode = false;
        const len = text.length;

        while (i < len) {
            if (text.startsWith("```", i)) {
                inCodeBlock = !inCodeBlock;
                result += "```";
                i += 3;
                continue;
            }
            if (text.startsWith("`", i) && !inCodeBlock) {
                inInlineCode = !inInlineCode;
                result += "`";
                i += 1;
                continue;
            }

            if (inCodeBlock || inInlineCode) {
                result += text[i];
                i++;
                continue;
            }

            if (text[i] === '<') {
                regex.lastIndex = i;
                const match = regex.exec(text);
                if (match && match.index === i) {
                    const tag = match[0];
                    const escaped = tag.replace(/</g, "&lt;").replace(/>/g, "&gt;");
                    result += escaped;
                    i += tag.length;
                    continue;
                }
            }

            result += text[i];
            i++;
        }

        return result;
    }

    /**
     * Checks if XML tag parsing should be bypassed (e.g. for known reasoning / native tool models).
     * @param {Object|null} message 
     * @param {Object|null} session 
     * @param {boolean|null} explicitSkip 
     * @returns {boolean}
     */
    shouldSkipXmlParsing(message = null, session = null, explicitSkip = null) {
        if (explicitSkip !== null && explicitSkip !== undefined) return explicitSkip;
        if (message && (message.thought !== undefined || message.thoughtSignature || message.isThinking)) return true;
        const targetSession = session || this.aiManager.activeSession;
        return this.aiManager.isKnownReasoningModel ? this.aiManager.isKnownReasoningModel(targetSession) : false;
    }

    /**
     * Extracts thought and clean body text from raw content and structured message,
     * seamlessly handling both closed tags and actively streaming unclosed thought tags.
     * @param {string} content 
     * @param {Object|null} message 
     * @param {boolean|null} skipXml 
     * @returns {{ thinkContent: string, bodyContent: string, isClosed: boolean }}
     */
    extractThoughtAndBody(content, message = null, skipXml = null) {
        let thinkContent = (message?.thought || "").trim();
        let bodyContent = content || "";
        const shouldSkip = this.shouldSkipXmlParsing(message, null, skipXml);

        if (shouldSkip) {
            const isClosed = message?.isThinking ? false : true;
            return { thinkContent, bodyContent, isClosed };
        }

        let isClosed = true;

        if (bodyContent) {
            // Check if content begins with a thought block (closed or unclosed/streaming)
            const openMatch = bodyContent.match(/^(?:\s*<(?:thought|think|thinking)>|\s*<\|channel\>thought\n)/i);
            if (openMatch) {
                const openTag = openMatch[0];
                const contentStart = openMatch.index + openTag.length;
                const closeMatch = bodyContent.match(/<\/(?:thought|think|thinking)>|<\|channel\>/i);
                if (closeMatch) {
                    // Closed thought block
                    if (!thinkContent) {
                        thinkContent = bodyContent.substring(contentStart, closeMatch.index).trim();
                    }
                    bodyContent = bodyContent.substring(closeMatch.index + closeMatch[0].length).trim();
                    isClosed = true;
                } else {
                    // Unclosed thought block (actively streaming thinking)
                    if (!thinkContent) {
                        thinkContent = bodyContent.substring(contentStart).trim();
                    }
                    bodyContent = "";
                    isClosed = false;
                }
            } else {
                // If thought tags are present inside bodyContent
                if (/<(?:thought|think|thinking)>[\s\S]*?<\/(?:thought|think|thinking)>/i.test(bodyContent)) {
                    if (!thinkContent) {
                        const m = bodyContent.match(/<(?:thought|think|thinking)>([\s\S]*?)<\/(?:thought|think|thinking)>/i);
                        if (m) thinkContent = m[1].trim();
                    }
                    bodyContent = bodyContent.replace(/<(?:thought|think|thinking)>[\s\S]*?<\/(?:thought|think|thinking)>/gi, '').trim();
                }
                if (/<\|channel\>thought\n[\s\S]*?(?:<\|channel\>|$)/i.test(bodyContent)) {
                    if (!thinkContent) {
                        const m = bodyContent.match(/<\|channel\>thought\n([\s\S]*?)(?:<\|channel\>|$)/i);
                        if (m) thinkContent = m[1].trim();
                    }
                    bodyContent = bodyContent.replace(/<\|channel\>thought\n[\s\S]*?(?:<\|channel\>|$)/gi, '').trim();
                }
            }
        }

        return { thinkContent, bodyContent, isClosed };
    }

    renderResponseContent(content, message = null, isNew = false, skipXml = null, session = null) {
        if (!content && (!message || (!message.toolCalls && !message.thought))) return "";

        // Source session: the session this message belongs to (not necessarily the active tab).
        const srcSession = session || this.aiManager.activeSession;

        let isFailed = false;
        if (message && srcSession && srcSession.messages) {
            const index = srcSession.messages.findIndex(m => m.id === message.id);
            if (index !== -1 && index + 1 < srcSession.messages.length) {
                const nextMessage = srcSession.messages[index + 1];
                if (nextMessage && nextMessage.type === "tool_response") {
                    const responseContent = nextMessage.content || "";
                    const prefixMatch = responseContent.match(/^\[Tool Response: [^\]]+\]\s*\n\s*/i);
                    if (prefixMatch) {
                        const toolResultText = responseContent.substring(prefixMatch[0].length).trim();
                        if (toolResultText.toLowerCase().startsWith("error")) {
                            isFailed = true;
                        }
                    }
                }
            }
        }

        const shouldSkip = this.shouldSkipXmlParsing(message, srcSession, skipXml);
        const { thinkContent, bodyContent, isClosed } = this.extractThoughtAndBody(content, message, shouldSkip);
        let rawContent = bodyContent;

        const parsed = this.parseBlocks(rawContent, shouldSkip);
        const rangesToRemove = [];

        if (parsed.planBlock) {
            const planText = rawContent.substring(parsed.planBlock.contentStartIdx, parsed.planBlock.contentEndIdx).trim();
            if (isNew && planText && srcSession && srcSession.implementationPlan !== planText) {
                srcSession.implementationPlan = planText;

                workspaceClient.setSession(srcSession.id, srcSession);

                if (window.ui.openPlanAndTaskList) {
                    const isOpen = (window.ui.leftTabs?.tabs?.some(t => t.config?.path === "plan_tasks")) ||
                        (window.ui.rightTabs?.tabs?.some(t => t.config?.path === "plan_tasks"));
                    if (!isOpen) {
                        window.ui.openPlanAndTaskList();
                    }
                }
            }
            rangesToRemove.push({ startIdx: parsed.planBlock.startIdx, endIdx: parsed.planBlock.endIdx });
        }

        if (parsed.taskListBlock) {
            const tasksText = rawContent.substring(parsed.taskListBlock.contentStartIdx, parsed.taskListBlock.contentEndIdx).trim();
            const formattedTasks = this.formatTaskList(tasksText);
            if (isNew && formattedTasks && srcSession && srcSession.taskList !== formattedTasks) {
                srcSession.taskList = formattedTasks;
                this.aiManager._updateAgentProgressPanel();
                workspaceClient.setSession(srcSession.id, srcSession);
            }
            rangesToRemove.push({ startIdx: parsed.taskListBlock.startIdx, endIdx: parsed.taskListBlock.endIdx });
        }

        let taskListUpdated = false;
        for (const block of parsed.completeTaskBlocks) {
            const taskText = rawContent.substring(block.contentStartIdx, block.contentEndIdx).trim();
            if (isNew && taskText && srcSession && srcSession.taskList) {
                const escapedTaskText = taskText.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
                const checkboxRegex = new RegExp(`([\\-*]\\s*\\[\\s*\\]\\s*)${escapedTaskText}`, 'i');
                if (checkboxRegex.test(srcSession.taskList)) {
                    srcSession.taskList = srcSession.taskList.replace(checkboxRegex, (match, bulletGroup) => {
                        return bulletGroup.replace(/\[\s*\]/, '[x]') + taskText;
                    });
                    taskListUpdated = true;
                }
            }
            rangesToRemove.push({ startIdx: block.startIdx, endIdx: block.endIdx });
        }

        if (isNew && taskListUpdated) {
            this.aiManager._updateAgentProgressPanel();
            workspaceClient.setSession(srcSession.id, srcSession);
        }

        let thinkHtml = "";
        let thoughtSeconds = null;
        if (message && message.thoughtDurationMs !== undefined) {
            thoughtSeconds = (message.thoughtDurationMs / 1000).toFixed(1);
        }

        if (thinkContent) {
            let thinkLabel = "Thinking...";
            if (isClosed) {
                const firstLine = thinkContent.split('\n').map(l => l.trim()).find(l => l.length > 0) || "Thought Process";
                thinkLabel = this._escapeHtml(thoughtSeconds ? `${firstLine} (${thoughtSeconds}s)` : firstLine);
            }
            const thinkSegments = this.segmentThoughtContent(thinkContent);
            const thinkSegmentsHtml = thinkSegments.map(seg => `<div class="thought-segment">${this.aiManager.md.render(shouldSkip ? this.escapeFauxTags(seg) : seg)}</div>`).join('');
            thinkHtml = `
                <div class="thought-block" ${isClosed ? "" : "expanded"}>
                    <div class="thought-header" onclick="this.parentElement.dataset.userToggled = 'true'; this.parentElement.hasAttribute('expanded') ? this.parentElement.removeAttribute('expanded') : this.parentElement.setAttribute('expanded', '')">
                        <ui-icon>chevron_right</ui-icon>
                        <span class="thought-label" title="${thinkLabel}">${thinkLabel}</span>
                    </div>
                    <div class="thought-content">
                        ${thinkSegmentsHtml}
                    </div>
                </div>
            `;
        }

        const mainContent = this.removeRanges(rawContent, rangesToRemove);
        let finalHtml = thinkHtml;
        const finalParsed = this.parseBlocks(mainContent, shouldSkip);

        // 1. If message has structured JSON toolCalls, prioritize rendering them and strip any XML blocks from content
        if (message && message.toolCalls && message.toolCalls.length > 0) {
            // Strip any leftover XML tool tags from mainContent if XML parsing is active
            const cleanContent = shouldSkip ? mainContent : mainContent
                .replace(/<tool_call\s+name=["']([^"']+)["']\s*>[\s\S]*?<\/tool_call>/gi, '')
                .replace(/<tool_call[\s\S]*?>/gi, '')
                .replace(/<\/tool_call>/gi, '')
                .trim();
            if (cleanContent) {
                finalHtml += this.aiManager.md.render(shouldSkip ? this.escapeFauxTags(cleanContent) : cleanContent);
            }
            for (let tcIdx = 0; tcIdx < message.toolCalls.length; tcIdx++) {
                const tc = message.toolCalls[tcIdx];
                const callObj = tc.functionCall || tc;
                const toolName = callObj.name || tc.name || "";
                let args = callObj.args || callObj.arguments || {};
                if (typeof args === 'string') {
                    try { args = JSON.parse(args); } catch(e) { args = {}; }
                }

                finalHtml += this._renderSingleToolCallCard(toolName, args, tc, tcIdx, message, srcSession);
            }
        } else if (finalParsed.toolCallBlocks.length > 0) {
            // 2. Fallback for legacy XML tool call blocks in content (e.g. during streaming or unmigrated turns)
            let lastIdx = 0;
            for (const tc of finalParsed.toolCallBlocks) {
                const toolName = tc.name;
                const toolArgs = mainContent.substring(tc.contentStartIdx, tc.contentEndIdx);
                const isClosed = tc.closed;
                const args = this.parseToolArgs(toolArgs);

                const beforeText = mainContent.substring(lastIdx, tc.startIdx);
                if (beforeText.trim()) {
                    finalHtml += this.aiManager.md.render(beforeText);
                }
                lastIdx = tc.endIdx;

                if (toolName === "create_implementation_plan" || toolName === "update_task_list" || toolName === "complete_task") {
                    continue;
                }

                let icon = "extension";
                if (toolName.includes("read")) icon = "find_in_page";
                else if (toolName.includes("list")) icon = "folder_open";
                else if (toolName.includes("search")) icon = "search";
                else if (toolName.includes("edit")) icon = "edit";
                else if (toolName.includes("create")) icon = "create_new_folder";
                else if (toolName.includes("open")) icon = "launch";
                else if (toolName.includes("fetch") || toolName.includes("web")) icon = "language";
                else if (toolName === "query") icon = "help";

                let label = `<code>${toolName}</code>`;
                const fileActions = ["edit_file", "read_file", "create_file", "find_file", "open_file", "search_in_file", "read_file_outline", "edit_remove_lines", "refactor_copy_lines"];
                const filePath = args.path || args.filePath || args.filepath || args.file || args.targetPath || args.target_file || args.target;
                if (toolName === "search_files") {
                    const queryText = args.query || "";
                    const truncatedQuery = queryText.length > 50 ? queryText.substring(0, 50) + "..." : queryText;
                    const queryHtml = truncatedQuery ? ` <span class="tool-call-query">"${this._escapeHtml(truncatedQuery)}"</span>` : "";
                    const searchPath = args.path || args.dir || args.targetPath || args.target;
                    const pathInfo = searchPath ? ` <span class="tool-call-cwd" style="opacity:0.8; font-size:0.9em;">(in <code>${this._escapeHtml(searchPath)}</code>)</span>` : "";
                    label = `<code>${toolName}:</code>${queryHtml}${pathInfo}`;
                } else if (args.url) {
                    const rawUrl = args.url.trim();
                    const displayUrl = rawUrl.length > 55 ? rawUrl.substring(0, 55) + "..." : rawUrl;
                    let urlSuffix = "";
                    const grep = args.grep ?? args.search ?? args.query;
                    if (grep && typeof grep === 'string' && grep.trim()) {
                        const shortGrep = grep.trim().length > 25 ? grep.trim().substring(0, 25) + "..." : grep.trim();
                        urlSuffix += ` grep:"${shortGrep}"`;
                    } else {
                        const start = parseInt(args.startLine ?? args.startline ?? args.start_line ?? args.start ?? args.offset ?? args.fromLine, 10);
                        const count = parseInt(args.lineCount ?? args.linecount ?? args.line_count ?? args.count ?? args.limit ?? args.lines ?? args.numLines, 10);
                        const end = parseInt(args.endLine ?? args.endline ?? args.end_line ?? args.end ?? args.toLine, 10);
                        if (!isNaN(start) && !isNaN(count)) {
                            const calculatedEnd = start + count - 1;
                            urlSuffix += calculatedEnd > start ? ` #L${start}-${calculatedEnd}` : ` #L${start}`;
                        } else if (!isNaN(start) && !isNaN(end)) {
                            urlSuffix += ` #L${start}-${end}`;
                        } else if (!isNaN(start)) {
                            urlSuffix += ` #L${start}`;
                        } else if (!isNaN(count) && count > 0) {
                            urlSuffix += ` #L1-${count}`;
                        }
                    }
                    if (args.no_summary || args.noSummary) {
                        urlSuffix += ` (raw)`;
                    }
                    label = `<code>${toolName}:</code> <a href="${this._escapeHtml(rawUrl)}" target="_blank" rel="noopener noreferrer" class="tool-call-link" title="${this._escapeHtml(rawUrl)}">${this._escapeHtml(displayUrl)}</a>${urlSuffix ? ` <span class="tool-call-range" style="opacity: 0.8; font-family: monospace;">${this._escapeHtml(urlSuffix)}</span>` : ""}`;
                } else if (filePath) {
                    if (fileActions.includes(toolName)) {
                        const shortFile = filePath.split('/').pop() || filePath;
                        const rawStart = args.startLine ?? args.startline ?? args.start_line ?? args.start ?? args.offset ?? args.fromLine ?? args.line ?? (Array.isArray(args.edits) && args.edits[0] ? (args.edits[0].line ?? args.edits[0].startLine) : undefined);
                        const start = parseInt(rawStart, 10);
                        const count = parseInt(args.lineCount ?? args.linecount ?? args.line_count ?? args.count ?? args.limit ?? args.lines ?? args.numLines, 10);
                        const end = parseInt(args.endLine ?? args.endline ?? args.end_line ?? args.end ?? args.toLine, 10);
                        let targetLine = (!isNaN(start) && start > 0) ? start : null;
                        if (!targetLine && toolName === "read_file" && !isNaN(count) && count > 0) {
                            targetLine = 1;
                        }
                        const lineAttr = targetLine ? ` line="${targetLine}"` : "";
                        let fileChipHtml = `<ui-filechip filename="${this._escapeHtml(shortFile)}" path="${this._escapeHtml(filePath)}"${lineAttr}></ui-filechip>`;
                        if (toolName === "read_file") {
                            let rangeText = "";
                            if (!isNaN(start) && !isNaN(end)) {
                                rangeText = ` #L${start}-${end}`;
                            } else if (!isNaN(start) && !isNaN(count)) {
                                const calculatedEnd = start + count - 1;
                                rangeText = calculatedEnd > start ? ` #L${start}-${calculatedEnd}` : ` #L${start}`;
                            } else if (!isNaN(start)) {
                                rangeText = ` #L${start}`;
                            } else if (!isNaN(count) && count > 0) {
                                rangeText = ` #L1-${count}`;
                            }
                            fileChipHtml += rangeText;
                        } else if (toolName === "search_in_file") {
                            const queryText = args.query || "";
                            const truncatedQuery = queryText.length > 20 ? queryText.substring(0, 20) + "..." : queryText;
                            if (truncatedQuery) fileChipHtml += ` <span class="tool-call-query">"${this._escapeHtml(truncatedQuery)}"</span>`;
                        } else if (toolName === "edit_file") {
                            let searchLines = 0, replaceLines = 0, replaceBytes = 0;
                            let editsList = args.edits;
                            if (typeof editsList === 'string') {
                                try { editsList = JSON.parse(editsList); } catch (_) { editsList = []; }
                            }
                            if (Array.isArray(editsList) && editsList.length > 0) {
                                for (const ed of editsList) {
                                    const s = ed.search !== undefined ? ed.search : ed.searchString;
                                    const r = ed.replace !== undefined ? ed.replace : ed.replacementString;
                                    if (s) searchLines += s.split('\n').length;
                                    if (r) {
                                        replaceLines += r.split('\n').length;
                                        replaceBytes += (new TextEncoder().encode(r)).length;
                                    }
                                }
                            } else {
                                const s = args.search !== undefined ? args.search : args.searchString;
                                const r = args.replace !== undefined ? args.replace : args.replacementString;
                                searchLines = (s && s.length > 0) ? s.split('\n').length : 0;
                                replaceLines = (r && r.length > 0) ? r.split('\n').length : 0;
                                replaceBytes = (new TextEncoder().encode(r || "")).length;
                            }
                            const editsBadge = (Array.isArray(editsList) && editsList.length > 1) ? `<span class="tool-call-edits-count">${editsList.length} edits</span> ` : "";
                            fileChipHtml += ` ${editsBadge}<span class="tool-call-bytes">${this.formatByteSize(replaceBytes)}</span> <span class="tool-call-lines-badge">[<span style="color: var(--color-success, #2ea44f);">+${replaceLines}</span> <span style="color: var(--color-error, #cf222e);">${searchLines > 0 ? `-${searchLines}` : '-0'}</span>]</span>`;
                        } else if (toolName === "create_file") {
                            const contentLines = (args.content && args.content.length > 0) ? args.content.split('\n').length : 0;
                            const contentBytes = (new TextEncoder().encode(args.content || "")).length;
                            fileChipHtml += ` <span class="tool-call-bytes">${this.formatByteSize(contentBytes)}</span> <span class="tool-call-lines-badge">[<span style="color: var(--color-success, #2ea44f);">+${contentLines}</span>]</span>`;
                        }
                        label = `<code>${toolName}:</code> ${fileChipHtml}`;
                    } else {
                        label = `<code>${toolName}:</code> <span class="tool-call-path" title="${this._escapeHtml(filePath)}">${this._escapeHtml(filePath)}</span>`;
                    }
                } else if (args.command) {
                    const truncatedCmd = args.command.length > 50 ? args.command.substring(0, 50) + "..." : args.command;
                    const cwdVal = args.cwd || args.dir;
                    const cwdInfo = cwdVal ? ` <span class="tool-call-cwd" style="opacity:0.8; font-size:0.9em;">(in <code>${this._escapeHtml(cwdVal.split('/').filter(Boolean).pop() || cwdVal)}</code>)</span>` : '';
                    label = `<code>${toolName}:</code> <span class="tool-call-query"><code>$ ${this._escapeHtml(truncatedCmd)}</code></span>${cwdInfo}`;
                } else if (args.query) {
                    label = `<code>${toolName}:</code> <span class="tool-call-query">"${this._escapeHtml(args.query)}"</span>`;
                } else if (toolName === "scratchpad_write") {
                    const mode = (args.mode || "replace").toLowerCase();
                    const contentStr = (args.content || args.notes || "").trim();
                    const snippet = contentStr.length > 40 ? contentStr.substring(0, 40) + "..." : contentStr;
                    label = `<code>${toolName} (${mode}):</code> <span class="tool-call-query">"${this._escapeHtml(snippet)}"</span>`;
                } else if (toolName === "scratchpad_clear") {
                    label = `<code>${toolName}</code>`;
                }

                let expanderHtml = "";
                if (toolName === "create_file" || toolName === "edit_file") {
                    let newContent = "";
                    if (toolName === "create_file") {
                        newContent = args.content || "";
                    } else if (Array.isArray(args.edits) && args.edits.length > 0) {
                        const lastEdit = args.edits[args.edits.length - 1];
                        newContent = lastEdit.replace || "";
                    } else {
                        newContent = args.replace || "";
                    }
                    if (newContent.length > 0) {
                        const allLines = newContent.split('\n');
                        const last5Lines = allLines.slice(-5);
                        const previewText = last5Lines.join('\n');
                        expanderHtml = `
                            <details class="tool-call-preview-expander" open ontoggle="this.dataset.userToggled = 'true'">
                                <summary class="tool-call-preview-summary">
                                    <ui-icon>expand_more</ui-icon>
                                    <span>Preview (last ${last5Lines.length} lines)</span>
                                </summary>
                                <pre class="tool-call-preview-code"><code>${this._escapeHtml(previewText)}</code></pre>
                            </details>
                        `;
                    }
                }

                let badgeClass = isClosed ? 'invoked' : 'preparing';
                let badgeText = isClosed ? 'Invoked' : 'Preparing...';

                finalHtml += `
                    <div class="tool-call-block compact">
                        <div class="tool-call-header compact">
                            <ui-icon>${icon}</ui-icon>
                            <span class="tool-call-title compact">${label}</span>
                            <span class="tool-call-status-badge compact ${badgeClass}">${badgeText}</span>
                        </div>
                        ${expanderHtml}
                    </div>
                `;
            }
            const remainingText = mainContent.substring(lastIdx);
            if (remainingText.trim()) {
                finalHtml += this.aiManager.md.render(shouldSkip ? this.escapeFauxTags(remainingText) : remainingText);
            }
        } else {
            if (mainContent.trim()) {
                finalHtml += this.aiManager.md.render(shouldSkip ? this.escapeFauxTags(mainContent) : mainContent);
            }
        }

        return finalHtml;
    }

    /**
     * Scan rendered message HTML and turn file-path-looking strings (bare relative paths and
     * @path tags) into clickable <ui-filechip> elements with the SAME markup/styling as the
     * edit_file tool card, so clicking one opens the file in the editor (the chat container
     * already listens for the chip's `file-focus-request` event).
     *
     * A token becomes a chip only when it resolves to an entry in the workspace file index AND
     * that file sits under one of the session's effective roots (a pinned session only chips
     * files from its pinned roots). Tokens inside code blocks, inline code, existing links, or
     * existing chips are left untouched. Never throws — returns the input HTML on any error.
     *
     * @param {string} html Rendered message HTML.
     * @param {object|null} session Session the message belongs to (scopes the path lookup to its effective roots).
     * @param {object} [opts] { skipText: only chip @path tags (not bare paths) }
     * @returns {string} HTML with path tokens replaced by chips.
     */
        applyFileChipsToHtml(html, session, opts = {}) {
            if (!html || typeof html !== "string") {
                return html || "";
            }
        try {
            const fileList = window.ui?.fileList;
            if (!fileList || !fileList.index?.files?.length) return html;

            // Effective roots for the session (all folders when nothing is pinned).
            let roots = null;
            try {
                roots = this.aiManager.getEffectiveWorkspaceFolders(session);
            } catch (_) { /* fall back to whole index */ }
            const normRoots = (Array.isArray(roots) && roots.length > 0)
                ? roots.map(r => String(r).replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")).filter(Boolean)
                : null;
            const underRoot = (p) => {
                if (!normRoots) return true;
                const np = String(p).replace(/\\/g, "/").replace(/^\/+/, "");
                return normRoots.some(root => np === root || np.startsWith(root + "/"));
            };

            // Resolve a token to a single indexed file item under the session's roots (or null).
            // getFilesByPath prefers exact matches, then tail/suffix matches. We accept the result
            // only when it resolves to exactly one file within the session's effective roots —
            // ambiguous (multiple) or out-of-root candidates are left as plain text.
            const resolveToken = (raw) => {
                const matches = fileList.getFilesByPath(raw);
                if (matches.length === 0) return null;
                const valid = matches.filter(m => underRoot(m.path));
                return valid.length === 1 ? valid[0] : null;
            };

            const chipHtml = (fileItem, displayToken) => {
                const shortFile = (fileItem.name || (fileItem.path || "").split("/").pop());
                const display = (displayToken || "").replace(/^@/, "");
                const title = this._escapeHtml(display || shortFile);
                return `<ui-filechip class="message-filechip" filename="${this._escapeHtml(shortFile)}" path="${this._escapeHtml(fileItem.path)}" title="${title}"></ui-filechip>`;
            };

            // Use a plain detached <div> as the working container. (<template>.content is a
            // DocumentFragment, which lacks .innerHTML, so serializing it yielded undefined.)
            const container = document.createElement("div");
            container.innerHTML = html;

            // Skip code blocks, inline code, existing links, and existing chips.
            const isProtected = (el) => !!(el && el.closest && el.closest("pre, code, a, ui-filechip, .tool-call-block, .tool-call-card"));

            // Candidate patterns. `@path` tokens and bare relative paths ending in a file
            // extension. Bare paths require at least one "/" to avoid matching plain words.
            const ext = String.raw`\.[a-zA-Z][a-zA-Z0-9]{0,9}`;
            const seg = String.raw`[A-Za-z0-9_][A-Za-z0-9_.\-]*`;
            const atPattern = new RegExp(String.raw`@(${seg}(?:/${seg})*${ext})`, "g");
            const barePattern = new RegExp(String.raw`(?<![\w@.])((?:${seg}/)+${seg}${ext})(?![\w])`, "g");

            const processText = (node, isTextOnly) => {
                const text = node.nodeValue;
                if (!text) return;
                const patterns = [];
                if (!isTextOnly) patterns.push(barePattern);
                patterns.push(atPattern);

                // Collect all matches across both patterns with their raw tokens, then merge
                // by position (dedup overlapping spans).
                const spans = [];
                for (const re of patterns) {
                    re.lastIndex = 0;
                    let m;
                    while ((m = re.exec(text)) !== null) {
                        // atPattern's token (m[1]) excludes the leading `@`, but the span covers the
                        // FULL match (m[0], including the `@`) so the chip replaces the whole `@tag`.
                        const token = m[1];
                        spans.push({ startIdx: m.index, endIdx: m.index + m[0].length, token, fileItem: resolveToken(token) });
                    }
                }
                if (spans.length === 0) return;
                // Sort by position; drop spans that are fully contained in an earlier, longer span.
                spans.sort((a, b) => a.startIdx - b.startIdx || (b.endIdx - b.startIdx) - (a.endIdx - a.startIdx));
                const kept = [];
                for (const s of spans) {
                    const prev = kept[kept.length - 1];
                    if (prev && prev.endIdx >= s.startIdx) {
                        // Overlap: keep the earlier (longer) span.
                        continue;
                    }
                    kept.push(s);
                }
                const good = kept.filter(s => s.fileItem);
                if (good.length === 0) return;

                const frag = document.createDocumentFragment();
                let lastIdx = 0;
                for (const s of good) {
                    if (s.startIdx > lastIdx) frag.appendChild(document.createTextNode(text.slice(lastIdx, s.startIdx)));
                    const chipEl = document.createElement("span");
                    chipEl.className = "message-filechip-wrap";
                    chipEl.innerHTML = chipHtml(s.fileItem, s.token);
                    frag.appendChild(chipEl.firstChild);
                    lastIdx = s.endIdx;
                }
                if (lastIdx < text.length) frag.appendChild(document.createTextNode(text.slice(lastIdx)));
                node.parentNode.replaceChild(frag, node);
            };

            const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
                acceptNode: (node) => (isProtected(node.parentElement) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT)
            });
            // Note: for text nodes directly under the container, isProtected() resolves
            // against the container itself, which matches no protected selector, so such
            // nodes are still scanned.
            const nodes = [];
            let n;
            while ((n = walker.nextNode())) nodes.push(n);
            for (const node of nodes) processText(node, opts.skipText === true);

            return container.innerHTML;
        } catch (e) {
            console.warn("[AIManagerMessageRenderer] applyFileChipsToHtml failed:", e);
            return html;
        }
    }

    _renderSingleToolCallCard(toolName, args, tc, tcIdx = 0, message = null, session = null) {
        // Source session: the session this message belongs to (not necessarily the active tab).
        const srcSession = session || this.aiManager.activeSession;
        let tcFailed = tc?.status === "failed";
        let toolResultDetail = "";
        if (srcSession && srcSession.messages && message) {
            const index = srcSession.messages.findIndex(m => m.id === message.id);
            if (index !== -1 && index + 1 < srcSession.messages.length) {
                const nextMessage = srcSession.messages[index + 1];
                if (nextMessage && nextMessage.type === "tool_response") {
                    const responseContent = nextMessage.content || "";
                    const sections = responseContent.split(/\n\n---\n\n/);
                    const section = sections[tcIdx] !== undefined ? sections[tcIdx] : responseContent;
                    const prefixMatch = section.match(/^\[Tool Response: [^\]]+\]\s*\n\s*/i);
                    const resultText = prefixMatch ? section.substring(prefixMatch[0].length).trim() : section.trim();
                    toolResultDetail = resultText;
                    if (!tc?.status && (resultText.toLowerCase().startsWith("error") || resultText.toLowerCase().includes("user rejected") || resultText.toLowerCase().includes("failed validation"))) {
                        tcFailed = true;
                    }
                }
            }
        }

        // Project management tools
        if (toolName === "create_implementation_plan" || toolName === "update_task_list" || toolName === "complete_task") {
            if (toolName === "create_implementation_plan") {
                const messages = srcSession?.messages || [];
                const status = message ? message.planStatus : (messages.find(m => m.id === message?.id)?.planStatus);
                let isPending = !status || status === "pending";
                let cardBg = "color-mix(in srgb, var(--theme) 8%, transparent)";
                let cardBorder = "1px solid color-mix(in srgb, var(--theme) 25%, transparent)";
                let cardColor = "var(--theme)";
                let iconName = "assignment";
                let titleText = "Implementation Plan Proposed";

                if (status === "accepted") {
                    cardBg = "rgba(45, 164, 78, 0.1)";
                    cardBorder = "1px solid rgba(45, 164, 78, 0.25)";
                    cardColor = "#2da44e";
                    iconName = "check_circle";
                    titleText = "Implementation Plan Accepted";
                } else if (status === "rejected") {
                    cardBg = "rgba(244, 67, 54, 0.08)";
                    cardBorder = "1px solid rgba(244, 67, 54, 0.25)";
                    cardColor = "var(--error-color, #f44336)";
                    iconName = "cancel";
                    titleText = "Implementation Plan Refined / Rejected";
                }

                let planHtml = `
                <div class="inline-implementation-plan-card" style="display: flex; flex-direction: column; gap: 8px; margin: 10px 0; background: ${cardBg}; border: ${cardBorder}; border-radius: var(--radius); padding: 12px; transition: all 0.2s ease;">
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <div class="banner-left" style="display: flex; align-items: center; gap: 8px; color: ${cardColor};">
                            <ui-icon style="color: ${cardColor}; font-size: 20px;">${iconName}</ui-icon>
                            <span style="font-weight: 600; font-size: 13px;">${titleText}</span>
                        </div>
                        <button class="open-plan-btn" style="display: flex; align-items: center; gap: 4px; background: transparent; border: 1px solid ${cardColor}; padding: 4px 8px; border-radius: 4px; cursor: pointer; color: ${cardColor}; font-weight: 600; font-size: 11px; transition: all 0.2s;" onclick="if(window.ui && window.ui.openPlanAndTaskList) window.ui.openPlanAndTaskList();" onmouseover="this.style.background='color-mix(in srgb, ${cardColor} 8%, transparent)'" onmouseout="this.style.background='transparent'">
                            <span>View Plan</span><ui-icon style="font-size: 14px;">open_in_new</ui-icon>
                        </button>
                    </div>
                `;
                if (isPending) {
                    planHtml += `
                    <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 8px;">
                        <textarea placeholder="Optional prompt/clarification for the agent..." style="width: 100%; min-height: 60px; padding: 8px; resize: vertical; background-color: var(--bg-body); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: var(--radius); font-family: inherit; box-sizing: border-box;"></textarea>
                        <div class="banner-actions" style="display: flex; justify-content: flex-end; gap: 8px;">
                            <button class="reject-plan-btn" style="display: flex; align-items: center; gap: 4px; background: transparent; color: var(--error-color, #f44336); border: 1px solid color-mix(in srgb, var(--error-color, #f44336) 50%, transparent); padding: 6px 12px; border-radius: 4px; cursor: pointer;" onclick="const comment = this.parentElement.previousElementSibling.value.trim(); if(window.ui && window.ui.aiManager) window.ui.aiManager.proceedWithImplementationPlan(comment, false);">
                                <ui-icon style="font-size: 16px;">close</ui-icon><span>Reject / Refine</span>
                            </button>
                            <button class="proceed-plan-btn" style="display: flex; align-items: center; gap: 4px; background: color-mix(in srgb, var(--theme) 15%, transparent); color: var(--text-primary); border: 1px solid var(--theme); padding: 6px 12px; border-radius: 4px; cursor: pointer;" onclick="const comment = this.parentElement.previousElementSibling.value.trim(); if(window.ui && window.ui.aiManager) window.ui.aiManager.proceedWithImplementationPlan(comment, true);">
                                <ui-icon style="font-size: 16px;">check</ui-icon><span>Accept Plan</span>
                            </button>
                        </div>
                    </div>
                    `;
                }
                planHtml += `</div>`;
                return planHtml;
            }
            return "";
        }

        let icon = "extension";
        if (toolName.includes("read")) icon = "find_in_page";
        else if (toolName.includes("list")) icon = "folder_open";
        else if (toolName.includes("search")) icon = "search";
        else if (toolName.includes("edit")) icon = "edit";
        else if (toolName.includes("create")) icon = "create_new_folder";
        else if (toolName.includes("open")) icon = "launch";
        else if (toolName.includes("fetch") || toolName.includes("web")) icon = "language";
        else if (toolName === "query") icon = "help";

        let label = `<code>${toolName}</code>`;
        const fileActions = ["edit_file", "read_file", "create_file", "find_file", "open_file", "search_in_file", "read_file_outline", "edit_remove_lines", "refactor_copy_lines"];
        const filePath = args.path || args.filePath || args.filepath || args.file || args.targetPath || args.target_file || args.target;
        if (toolName === "search_files") {
            const queryText = args.query || "";
            const truncatedQuery = queryText.length > 50 ? queryText.substring(0, 50) + "..." : queryText;
            const queryHtml = truncatedQuery ? ` <span class="tool-call-query">"${this._escapeHtml(truncatedQuery)}"</span>` : "";
            const searchPath = args.path || args.dir || args.targetPath || args.target;
            const pathInfo = searchPath ? ` <span class="tool-call-cwd" style="opacity:0.8; font-size:0.9em;">(in <code>${this._escapeHtml(searchPath)}</code>)</span>` : "";
            label = `<code>${toolName}:</code>${queryHtml}${pathInfo}`;
        } else if (args.url) {
            const rawUrl = (args.url || "").trim();
            const displayUrl = rawUrl.length > 55 ? rawUrl.substring(0, 55) + "..." : rawUrl;
            let urlSuffix = "";
            const grep = args.grep ?? args.search ?? args.query;
            if (grep && typeof grep === 'string' && grep.trim()) {
                const shortGrep = grep.trim().length > 25 ? grep.trim().substring(0, 25) + "..." : grep.trim();
                urlSuffix += ` grep:"${shortGrep}"`;
            } else {
                const start = parseInt(args.startLine ?? args.startline ?? args.start_line ?? args.start, 10);
                const count = parseInt(args.lineCount ?? args.linecount ?? args.line_count ?? args.count, 10);
                const end = parseInt(args.endLine ?? args.endline ?? args.end_line ?? args.end, 10);
                if (!isNaN(start) && !isNaN(count)) {
                    const calculatedEnd = start + count - 1;
                    urlSuffix += calculatedEnd > start ? ` #L${start}-${calculatedEnd}` : ` #L${start}`;
                } else if (!isNaN(start) && !isNaN(end)) {
                    urlSuffix += ` #L${start}-${end}`;
                } else if (!isNaN(start)) {
                    urlSuffix += ` #L${start}`;
                } else if (!isNaN(count) && count > 0) {
                    urlSuffix += ` #L1-${count}`;
                }
            }
            if (args.no_summary || args.noSummary) {
                urlSuffix += ` (raw)`;
            }
            label = `<code>${toolName}:</code> <a href="${this._escapeHtml(rawUrl)}" target="_blank" rel="noopener noreferrer" class="tool-call-link" title="${this._escapeHtml(rawUrl)}">${this._escapeHtml(displayUrl)}</a>${urlSuffix ? ` <span class="tool-call-range" style="opacity: 0.8; font-family: monospace;">${this._escapeHtml(urlSuffix)}</span>` : ""}`;
        } else if (filePath) {
            if (fileActions.includes(toolName)) {
                const shortFile = filePath.split('/').pop() || filePath;
                const rawStart = args.startLine ?? args.startline ?? args.start_line ?? args.start ?? args.offset ?? args.fromLine ?? args.line ?? (Array.isArray(args.edits) && args.edits[0] ? (args.edits[0].line ?? args.edits[0].startLine) : undefined);
                const start = parseInt(rawStart, 10);
                const count = parseInt(args.lineCount ?? args.linecount ?? args.line_count ?? args.count ?? args.limit ?? args.lines ?? args.numLines, 10);
                const end = parseInt(args.endLine ?? args.endline ?? args.end_line ?? args.end ?? args.toLine, 10);
                let targetLine = (!isNaN(start) && start > 0) ? start : null;
                if (!targetLine && toolName === "read_file" && !isNaN(count) && count > 0) {
                    targetLine = 1;
                }
                const lineAttr = targetLine ? ` line="${targetLine}"` : "";
                let fileChipHtml = `<ui-filechip filename="${this._escapeHtml(shortFile)}" path="${this._escapeHtml(filePath)}"${lineAttr}></ui-filechip>`;
                if (toolName === "read_file") {
                    if (!isNaN(start) && !isNaN(end)) {
                        fileChipHtml += ` #L${start}-${end}`;
                    } else if (!isNaN(start) && !isNaN(count)) {
                        const calculatedEnd = start + count - 1;
                        fileChipHtml += calculatedEnd > start ? ` #L${start}-${calculatedEnd}` : ` #L${start}`;
                    } else if (!isNaN(start)) {
                        fileChipHtml += ` #L${start}`;
                    } else if (!isNaN(count) && count > 0) {
                        fileChipHtml += ` #L1-${count}`;
                    }
                } else if (toolName === "search_in_file") {
                    const queryText = args.query || "";
                    const truncatedQuery = queryText.length > 20 ? queryText.substring(0, 20) + "..." : queryText;
                    if (truncatedQuery) fileChipHtml += ` <span class="tool-call-query">"${this._escapeHtml(truncatedQuery)}"</span>`;
                } else if (toolName === "edit_file") {
                    let searchLines = 0, replaceLines = 0, replaceBytes = 0;
                    let editsList = args.edits;
                    if (typeof editsList === 'string') {
                        try { editsList = JSON.parse(editsList); } catch (_) { editsList = []; }
                    }
                    if (Array.isArray(editsList) && editsList.length > 0) {
                        for (const ed of editsList) {
                            const s = ed.search !== undefined ? ed.search : ed.searchString;
                            const r = ed.replace !== undefined ? ed.replace : ed.replacementString;
                            if("string" != typeof s) continue
                            
                            if (s) searchLines += s.split('\n').length;
                            if("string" != typeof r) continue
                            if (r) {
                                replaceLines += r.split('\n').length;
                                replaceBytes += (new TextEncoder().encode(r)).length;
                            }
                        }
                    } else {
                        const s = args.search !== undefined ? args.search : args.searchString;
                        const r = args.replace !== undefined ? args.replace : args.replacementString;
                        searchLines = (s && s.length > 0) ? s.split('\n').length : 0;
                        replaceLines = (r && r.length > 0) ? r.split('\n').length : 0;
                        replaceBytes = (new TextEncoder().encode(r || "")).length;
                    }
                    const editsBadge = (Array.isArray(editsList) && editsList.length > 1) ? `<span class="tool-call-edits-count">${editsList.length} edits</span> ` : "";
                    fileChipHtml += ` ${editsBadge}<span class="tool-call-bytes">${this.formatByteSize(replaceBytes)}</span> <span class="tool-call-lines-badge">[<span style="color: var(--color-success, #2ea44f);">+${replaceLines}</span> <span style="color: var(--color-error, #cf222e);">${searchLines > 0 ? `-${searchLines}` : '-0'}</span>]</span>`;
                } else if (toolName === "create_file") {
                    const contentLines = (args.content && args.content.length > 0) ? args.content.split('\n').length : 0;
                    const contentBytes = (new TextEncoder().encode(args.content || "")).length;
                    fileChipHtml += ` <span class="tool-call-bytes">${this.formatByteSize(contentBytes)}</span> <span class="tool-call-lines-badge">[<span style="color: var(--color-success, #2ea44f);">+${contentLines}</span>]</span>`;
                }
                label = `<code>${toolName}:</code> ${fileChipHtml}`;
            } else {
                label = `<code>${toolName}:</code> <span class="tool-call-path" title="${this._escapeHtml(filePath)}">${this._escapeHtml(filePath)}</span>`;
            }
        } else if (args.command) {
            const truncatedCmd = args.command.length > 50 ? args.command.substring(0, 50) + "..." : args.command;
            const cwdVal = args.cwd || args.dir;
            const cwdInfo = cwdVal ? ` <span class="tool-call-cwd" style="opacity:0.8; font-size:0.9em;">(in <code>${this._escapeHtml(cwdVal.split('/').filter(Boolean).pop() || cwdVal)}</code>)</span>` : '';
            label = `<code>${toolName}:</code> <span class="tool-call-query"><code>$ ${this._escapeHtml(truncatedCmd)}</code></span>${cwdInfo}`;
        } else if (toolName === "scratchpad_write") {
            const mode = (args.mode || "replace").toLowerCase();
            const contentStr = (args.content || args.notes || "").trim();
            const snippet = contentStr.length > 40 ? contentStr.substring(0, 40) + "..." : contentStr;
            label = `<code>${toolName} (${mode}):</code> <span class="tool-call-query">"${this._escapeHtml(snippet)}"</span>`;
        } else if (toolName === "scratchpad_clear") {
            label = `<code>${toolName}</code>`;
        } else if (args.question) {
            const truncated = args.question.length > 60 ? args.question.substring(0, 60) + "..." : args.question;
            label = `<code>${toolName}:</code> <span class="tool-call-query">"${this._escapeHtml(truncated)}"</span>`;
        } else if (args.query) {
            const truncated = args.query.length > 50 ? args.query.substring(0, 50) + "..." : args.query;
            label = `<code>${toolName}:</code> <span class="tool-call-query">"${this._escapeHtml(truncated)}"</span>`;
        }

        let badgeClass = tcFailed ? 'failed' : 'invoked';
        let badgeText = tcFailed ? 'Failed' : 'Invoked';
        if (toolName === "sub_agent_complete") {
            badgeText = tcFailed ? 'Failed' : 'Completed';
        } else if (toolName === "query") {
            badgeText = tcFailed ? 'Failed' : 'Answered';
        }

        let expanderHtml = "";
        if (tcFailed && toolResultDetail) {
            expanderHtml = `
                <details class="tool-call-preview-expander" ontoggle="this.dataset.userToggled = 'true'">
                    <summary class="tool-call-preview-summary">
                        <ui-icon>expand_more</ui-icon>
                        <span>Error Details</span>
                    </summary>
                    <pre class="tool-call-preview-code"><code>${this._escapeHtml(toolResultDetail)}</code></pre>
                </details>
            `;
        } else if (toolName === "create_file" || toolName === "edit_file") {
            if (toolResultDetail) {
                // Call completed: surface the validation/result message instead of the
                // code preview so the user sees whether the edit was checked/verified.
                expanderHtml = `
                    <details class="tool-call-preview-expander" open ontoggle="this.dataset.userToggled = 'true'">
                        <summary class="tool-call-preview-summary">
                            <ui-icon>expand_more</ui-icon>
                            <span>Result</span>
                        </summary>
                        <pre class="tool-call-preview-code"><code>${this._escapeHtml(toolResultDetail)}</code></pre>
                    </details>
                `;
            } else {
                // Still in flight: show a code preview of the change being made.
                let newContent = "";
                if (toolName === "create_file") {
                    newContent = args.content || "";
                } else if (Array.isArray(args.edits) && args.edits.length > 0) {
                    const lastEdit = args.edits[args.edits.length - 1];
                    newContent = lastEdit?.replace || "";
                } else {
                    newContent = args.replace || "";
                }
                if ("string" == typeof newContent && newContent.length > 0) {
                    const allLines = newContent.split('\n');
                    const last5Lines = allLines.slice(-5);
                    const previewText = last5Lines.join('\n');
                    expanderHtml = `
                        <details class="tool-call-preview-expander" open ontoggle="this.dataset.userToggled = 'true'">
                            <summary class="tool-call-preview-summary">
                                <ui-icon>expand_more</ui-icon>
                                <span>Preview (last ${last5Lines.length} lines)</span>
                            </summary>
                            <pre class="tool-call-preview-code"><code>${this._escapeHtml(previewText)}</code></pre>
                        </details>
                    `;
                }
            }
        }

        if (toolName === "sub_agent_complete") {
            const resultText = args.result || "";
            const renderedResult = resultText.trim() ? this.aiManager.md.render(resultText) : "";
            return `
                <div class="tool-call-block sub-agent-complete-card">
                    <div class="tool-call-header">
                        <ui-icon>check_circle</ui-icon>
                        <span class="tool-call-title">Sub-Agent Task Completed</span>
                        <span class="tool-call-status-badge ${badgeClass}">${badgeText}</span>
                    </div>
                    <div class="tool-call-body">
                        <div class="sub-agent-result-label">Result:</div>
                        <div class="sub-agent-result-text">${renderedResult}</div>
                    </div>
                </div>
            `;
        } else {
            return `
                <div class="tool-call-block compact">
                    <div class="tool-call-header compact">
                        <ui-icon>${icon}</ui-icon>
                        <span class="tool-call-title compact">${label}</span>
                        <span class="tool-call-status-badge compact ${badgeClass}">${badgeText}</span>
                    </div>
                    ${expanderHtml}
                </div>
            `;
        }
    }

    getModelTurnSummary(content, message = null, skipXml = null, session = null) {
        let thoughtSeconds = null;
        if (message && message.thoughtDurationMs !== undefined) {
            thoughtSeconds = (message.thoughtDurationMs / 1000).toFixed(1);
        }

        // Source session: the session this message belongs to (not necessarily the active tab).
        const srcSession = session || this.aiManager.activeSession;
        const shouldSkip = this.shouldSkipXmlParsing(message, srcSession, skipXml);
        const { thinkContent, bodyContent, isClosed } = this.extractThoughtAndBody(content, message, shouldSkip);
        if (!isClosed) {
            return "Thinking...";
        }

        const parsed = this.parseBlocks(bodyContent || "", shouldSkip);
        
        // 1. Gather all tool calls (from message.toolCalls or parsed.toolCallBlocks)
        const toolCallsList = [];
        if (message && message.toolCalls && message.toolCalls.length > 0) {
            for (const tc of message.toolCalls) {
                const callObj = tc.functionCall || tc.function || tc;
                const name = callObj.name || tc.name || "";
                let rawArgs = callObj.args || callObj.arguments || tc.arguments || tc.args || {};
                let args = rawArgs;
                if (typeof rawArgs === 'string') {
                    try {
                        args = JSON.parse(rawArgs) || {};
                    } catch (_) {
                        args = {};
                    }
                }
                toolCallsList.push({ name, args, status: tc.status });
            }
        } else if (parsed.toolCallBlocks && parsed.toolCallBlocks.length > 0) {
            for (const tc of parsed.toolCallBlocks) {
                const name = tc.name;
                const toolArgs = bodyContent.substring(tc.contentStartIdx, tc.contentEndIdx);
                const args = this.parseToolArgs(toolArgs);
                toolCallsList.push({ name, args, closed: tc.closed });
            }
        }

        // 2. Resolve status for each tool call from following tool_response messages if not already on the tool call
        if (toolCallsList.length > 0 && message && srcSession && srcSession.messages) {
            const index = srcSession.messages.findIndex(m => m.id === message.id);
            if (index !== -1 && index + 1 < srcSession.messages.length) {
                const nextMessage = srcSession.messages[index + 1];
                if (nextMessage && nextMessage.type === "tool_response") {
                    const responseContent = nextMessage.content || "";
                    // Check individual tool response sections if accumulated
                    const sections = responseContent.split(/\n\n---\n\n/);
                    for (let i = 0; i < toolCallsList.length; i++) {
                        if (!toolCallsList[i].status) {
                            const section = sections[i] !== undefined ? sections[i] : responseContent;
                            const prefixMatch = section.match(/^\[Tool Response: [^\]]+\]\s*\n\s*/i);
                            const resultText = prefixMatch ? section.substring(prefixMatch[0].length).trim() : section.trim();
                            if (resultText.toLowerCase().startsWith("error") || resultText.toLowerCase().includes("user rejected") || resultText.toLowerCase().includes("failed validation")) {
                                toolCallsList[i].status = "failed";
                            } else {
                                toolCallsList[i].status = "success";
                            }
                        }
                    }
                }
            }
        }

        // Helper to format concise details for a tool call
        const getToolDetails = (toolName, args) => {
            if (!args) return "";
            const filePath = args.path || args.filePath || args.filepath || args.file || args.targetPath || args.target_file || args.target || args.source;
            if (toolName === "search_files") {
                const queryText = args.query || "";
                const shortQuery = queryText.length > 25 ? queryText.substring(0, 25) + "..." : queryText;
                const searchPath = filePath ? (filePath.split('/').filter(Boolean).pop() || filePath) : "";
                if (shortQuery && searchPath) return `"${shortQuery}" (in ${searchPath})`;
                if (shortQuery) return `"${shortQuery}"`;
                if (searchPath) return `(in ${searchPath})`;
                return "";
            }
            if (args.url) {
                const rawUrl = (args.url || '').trim();
                let text = rawUrl.length > 30 ? rawUrl.substring(0, 30) + "..." : rawUrl;
                const grep = args.grep ?? args.search ?? args.query;
                if (grep && typeof grep === 'string' && grep.trim()) {
                    const shortGrep = grep.trim().length > 15 ? grep.trim().substring(0, 15) + "..." : grep.trim();
                    text += ` grep:"${shortGrep}"`;
                } else {
                    const start = parseInt(args.startLine ?? args.startline ?? args.start_line ?? args.start ?? args.offset ?? args.fromLine, 10);
                    const count = parseInt(args.lineCount ?? args.linecount ?? args.line_count ?? args.count ?? args.limit ?? args.lines ?? args.numLines, 10);
                    const end = parseInt(args.endLine ?? args.endline ?? args.end_line ?? args.end ?? args.toLine, 10);
                    if (!isNaN(start) && !isNaN(count)) {
                        const calculatedEnd = start + count - 1;
                        text += calculatedEnd > start ? ` #L${start}-${calculatedEnd}` : ` #L${start}`;
                    } else if (!isNaN(start) && !isNaN(end)) {
                        text += ` #L${start}-${end}`;
                    } else if (!isNaN(start)) {
                        text += ` #L${start}`;
                    } else if (!isNaN(count) && count > 0) {
                        text += ` #L1-${count}`;
                    }
                }
                if (args.no_summary || args.noSummary) {
                    text += ` (raw)`;
                }
                return text;
            } else if (args.command) {
                const shortCmd = args.command.length > 30 ? args.command.substring(0, 30) + "..." : args.command;
                const cwdVal = args.cwd || args.dir;
                const cwdInfo = cwdVal ? ` (in ${this._escapeHtml(cwdVal.split('/').filter(Boolean).pop() || cwdVal)})` : '';
                return `$ ${this._escapeHtml(shortCmd)}${cwdInfo}`;
            } else if (filePath) {
                const shortFile = filePath.split('/').pop() || filePath;
                let details = shortFile;
                if (toolName === "read_file") {
                    const start = parseInt(args.startLine ?? args.startline ?? args.start_line ?? args.start ?? args.offset ?? args.fromLine, 10);
                    const count = parseInt(args.lineCount ?? args.linecount ?? args.line_count ?? args.count ?? args.limit ?? args.lines ?? args.numLines, 10);
                    const end = parseInt(args.endLine ?? args.endline ?? args.end_line ?? args.end ?? args.toLine, 10);
                    if (!isNaN(start) && !isNaN(end)) {
                        details += ` #L${start}-${end}`;
                    } else if (!isNaN(start) && !isNaN(count)) {
                        const calculatedEnd = start + count - 1;
                        details += calculatedEnd > start ? ` #L${start}-${calculatedEnd}` : ` #L${start}`;
                    } else if (!isNaN(start)) {
                        details += ` #L${start}`;
                    } else if (!isNaN(count) && count > 0) {
                        details += ` #L1-${count}`;
                    }
                } else if (toolName === "edit_file" && (args.edits || args.search !== undefined || args.searchString !== undefined || args.replace !== undefined || args.replacementString !== undefined)) {
                    let searchLines = 0, replaceLines = 0, replaceBytes = 0;
                    let editsList = args.edits;
                    if (typeof editsList === 'string') {
                        try { editsList = JSON.parse(editsList); } catch (_) { editsList = []; }
                    }
                    if (Array.isArray(editsList) && editsList.length > 0) {
                        for (const ed of editsList) {
                            const s = ed.search !== undefined ? ed.search : ed.searchString;
                            const r = ed.replace !== undefined ? ed.replace : ed.replacementString;
                            
                            if("string" != typeof s) continue
                            if (s) searchLines += s.split('\n').length;
                            
                            if("string" != typeof r) continue
                            if (r) {
                                replaceLines += r.split('\n').length;
                                replaceBytes += (new TextEncoder().encode(r)).length;
                            }
                        }
                    } else {
                        const s = args.search !== undefined ? args.search : args.searchString;
                        const r = args.replace !== undefined ? args.replace : args.replacementString;
                        searchLines = (s && s.length > 0) ? s.split('\n').length : 0;
                        replaceLines = (r && r.length > 0) ? r.split('\n').length : 0;
                        replaceBytes = (new TextEncoder().encode(r || "")).length;
                    }
                    const editCountStr = (Array.isArray(editsList) && editsList.length > 1) ? ` (${editsList.length} edits)` : "";
                    details += `${editCountStr} (+${replaceLines} -${searchLines}, ${this.formatByteSize(replaceBytes, true)})`;
                } else if (toolName === "create_file" && args.content !== undefined) {
                    const contentLines = (args.content && args.content.length > 0) ? args.content.split('\n').length : 0;
                    const contentBytes = (new TextEncoder().encode(args.content || "")).length;
                    details += ` (+${contentLines}, ${this.formatByteSize(contentBytes, true)})`;
                } else if (toolName === "search_in_file" && args.query) {
                    const queryText = args.query || "";
                    const truncatedQuery = queryText.length > 20 ? queryText.substring(0, 20) + "..." : queryText;
                    if (truncatedQuery) details += ` "${truncatedQuery}"`;
                }
                return details;
            } else if (toolName === "scratchpad_write") {
                const mode = (args.mode || "replace").toLowerCase();
                const contentStr = (args.content || args.notes || "").trim();
                const snippet = contentStr.length > 25 ? contentStr.substring(0, 25) + "..." : contentStr;
                return `(${mode}) "${this._escapeHtml(snippet)}"`;
            } else if (toolName === "scratchpad_clear") {
                return "";
            } else if (args.query) {
                const shortQuery = args.query.length > 25 ? args.query.substring(0, 25) + "..." : args.query;
                return `"${this._escapeHtml(shortQuery)}"`;
            }
            return "";
        };

        let toolSummary = "";
        if (toolCallsList.length > 0) {
            const formattedCalls = toolCallsList.map(tc => {
                const statusClass = tc.status === "success" ? "success" : (tc.status === "failed" ? "failed" : "pending");
                const details = getToolDetails(tc.name, tc.args);
                const detailsHtml = details ? ` <span style="opacity:0.85;">${this._escapeHtml(details)}</span>` : "";
                return `<code class="turn-tool-chip ${statusClass}">${this._escapeHtml(tc.name)}</code>${detailsHtml}`;
            });
            toolSummary = formattedCalls.join(", ");
        }

        // Calculate text words if no tool call, or in addition
        const rangesToRemove = [];
        if (parsed.toolCallBlocks) {
            parsed.toolCallBlocks.forEach(b => rangesToRemove.push({ startIdx: b.startIdx, endIdx: b.endIdx }));
        }
        const textOnly = this.removeRanges(bodyContent || "", rangesToRemove).trim();
        const wordCount = textOnly ? textOnly.split(/\s+/).filter(Boolean).length : 0;

        let prefix = thoughtSeconds ? `${thoughtSeconds}s: ` : "";
        if (toolSummary) {
            return `${prefix}${toolSummary}`;
        } else if (wordCount > 0) {
            return `${prefix}responded ${wordCount} words`;
        } else if (thoughtSeconds) {
            return `Thought ${thoughtSeconds}s`;
        }
        return `Model Response`;
    }

    getModelTurnTokens(content, message = null, session = null) {
        if (!message) return "";

        const activeAI = this.aiManager.ai;
        const srcSession = session || this.aiManager.activeSession;
        // Post-transform message copies stashed by prepareMessagesForAI (rebuilt each
        // pass). Keyed by message id: the "old" model turns whose tool-call args were
        // collapsed / thought stripped, and any old raw web_fetch tool_response whose
        // body was truncated. Used to render a [current/original] chip on exactly the
        // piece each turn actually shrank (output, thought, or tool result).
        const displayMap = srcSession?._displayTokens || null;

        // Output tokens = the model's own message content + any tool-call arguments
        // (the cost lives in the call args). Same computation for original and copy.
        const outTokensOf = (msg) => {
            if (!msg) return 0;
            if (activeAI) {
                let fullOutputText = msg.content || "";
                if (msg.toolCalls && msg.toolCalls.length > 0) {
                    for (const tc of msg.toolCalls) {
                        const callObj = tc.functionCall || tc;
                        const tcText = `${callObj.name || ""}: ${JSON.stringify(callObj.args || callObj.arguments || {})}`;
                        if (!fullOutputText.includes(tcText)) fullOutputText += "\n" + tcText;
                    }
                }
                return activeAI.estimateTokens([{ role: 'assistant', content: fullOutputText }]);
            }
            return typeof msg.tokenCount === 'number' ? msg.tokenCount : 0;
        };
        const thoughtTokensOf = (msg) => {
            if (msg && msg.thought && activeAI) {
                return activeAI.estimateTokens([{ role: 'assistant', content: msg.thought }]);
            }
            return 0;
        };
        const responseTokensOf = (msg) => {
            if (!msg) return null;
            if (typeof msg.tokenCount === 'number') return msg.tokenCount;
            if (activeAI) return activeAI.estimateTokens([msg]);
            return null;
        };

        // The original (persisted) values.
        let outputTokens = 0;
        if (activeAI) {
            let fullOutputText = content || message.content || "";
            if (message.toolCalls && message.toolCalls.length > 0) {
                for (const tc of message.toolCalls) {
                    const callObj = tc.functionCall || tc;
                    const tcText = `${callObj.name || ""}: ${JSON.stringify(callObj.args || callObj.arguments || {})}`;
                    if (!fullOutputText.includes(tcText)) fullOutputText += "\n" + tcText;
                }
            }
            outputTokens = activeAI.estimateTokens([{ role: 'assistant', content: fullOutputText }]);
        } else if (typeof message.tokenCount === 'number') {
            outputTokens = message.tokenCount;
        }
        let thoughtTokens = thoughtTokensOf(message);

        // The matching tool_response (original) + its post-transform copy, if any.
        let inputTokens = null;
        let nextOriginal = null;
        if (srcSession && srcSession.messages) {
            const index = srcSession.messages.findIndex(m => m.id === message.id);
            if (index !== -1 && index + 1 < srcSession.messages.length) {
                const nextMessage = srcSession.messages[index + 1];
                if (nextMessage && nextMessage.type === "tool_response") {
                    nextOriginal = nextMessage;
                    inputTokens = responseTokensOf(nextMessage);
                }
            }
        }

        // Post-transform copies (the pieces the deterministic passes actually shrank).
        const displayModel = displayMap && message?.id ? displayMap[message.id] : null;
        const displayResp = displayMap && nextOriginal?.id ? displayMap[nextOriginal.id] : null;
        const currentOut = displayModel ? outTokensOf(displayModel) : outputTokens;
        const currentCot = displayModel ? thoughtTokensOf(displayModel) : thoughtTokens;
        const currentIn = displayResp ? responseTokensOf(displayResp) : inputTokens;

        const getTokenColorClass = (tokens) => {
            if (tokens >= 3000) return "tag-red";
            if (tokens >= 2000) return "tag-orange";
            if (tokens >= 1000) return "tag-yellow";
            return "tag-blue";
        };
        // Compact [current/original] chip when a transform shrank this piece, else a
        // plain number. Color is keyed on the (smaller) current value.
        const chip = (current, original, baseClass, label) => {
            const color = getTokenColorClass(current);
            if (original > 0 && current < original) {
                return `<span class="token-count-tag ${baseClass ? baseClass + " " : ""}${color}" title="${label}: ${current} (originally ${original}; saved ${original - current} via deterministic transforms)">${current}<span class="token-count-orig">/${original}</span></span>`;
            }
            return `<span class="token-count-tag ${baseClass ? baseClass + " " : ""}${color}" title="${label}: ${current}">${current}</span>`;
        };

        const outTag = chip(currentOut, outputTokens, "", "Output tokens");
        const cotTag = thoughtTokens > 0 || currentCot > 0
            ? `${chip(currentCot, thoughtTokens, "tag-purple", "Chain-of-thought tokens")}<span class="turn-tokens-sep">|</span>`
            : "";

        if (inputTokens !== null || currentIn !== null) {
            const inTag = chip(currentIn ?? inputTokens, inputTokens ?? currentIn, "", "Tool result input tokens");
            return `${inTag}<span class="turn-tokens-sep">|</span>${cotTag}${outTag}`;
        }

        return `${cotTag}${outTag}`;
    }

    inferLanguageFromDiff(diffContent) {
        if (!window.ace_modes) {
            console.warn("AIManager: window.ace_modes is not available. Cannot infer language for diff highlighting.");
            return null;
        }

        const filenameMatch = diffContent.match(/^\+\+\+\s(?:b\/)?(.+?)(?:\t.*)?$/m);
        if (!filenameMatch || !filenameMatch[1]) {
            return null;
        }
        const filename = filenameMatch[1];

        for (const lang in window.ace_modes) {
            const mode = window.ace_modes[lang];
            if (mode && mode.extRe instanceof RegExp) {
                mode.extRe.lastIndex = 0;
                if (mode.extRe.test(filename)) {
                    return lang;
                }
            }
        }

        return null;
    }

    parseBlocks(content, skipXml = false) {
        if (!content || skipXml) return { planBlock: null, taskListBlock: null, completeTaskBlocks: [], toolCallBlocks: [] };
        let inCodeBlock = false;
        let inInlineCode = false;

        let planBlock = null;
        let taskListBlock = null;
        const completeTaskBlocks = [];
        const toolCallBlocks = [];

        let activeBlock = null; 

        let i = 0;
        const len = content.length;

        while (i < len) {
            if (activeBlock) {
                if (activeBlock.type === 'plan') {
                    if (content.startsWith("</implementation_plan>", i)) {
                        activeBlock.endIdx = i + 22;
                        activeBlock.contentEndIdx = i;
                        activeBlock.closed = true;
                        activeBlock = null;
                        inCodeBlock = false;
                        inInlineCode = false;
                        i += 22;
                        continue;
                    }
                } else if (activeBlock.type === 'taskList') {
                    if (content.startsWith("</task_list>", i)) {
                        activeBlock.endIdx = i + 12;
                        activeBlock.contentEndIdx = i;
                        activeBlock.closed = true;
                        activeBlock = null;
                        inCodeBlock = false;
                        inInlineCode = false;
                        i += 12;
                        continue;
                    }
                } else if (activeBlock.type === 'completeTask') {
                    if (content.startsWith("</complete_task>", i)) {
                        activeBlock.endIdx = i + 16;
                        activeBlock.contentEndIdx = i;
                        activeBlock.closed = true;
                        activeBlock = null;
                        inCodeBlock = false;
                        inInlineCode = false;
                        i += 16;
                        continue;
                    }
                } else if (activeBlock.type === 'toolCall') {
                    if (content.startsWith("</tool_call>", i)) {
                        activeBlock.endIdx = i + 12;
                        activeBlock.contentEndIdx = i;
                        activeBlock.closed = true;
                        activeBlock = null;
                        inCodeBlock = false;
                        inInlineCode = false;
                        i += 12;
                        continue;
                    }
                }
            }

            if (content.startsWith("```", i)) {
                inCodeBlock = !inCodeBlock;
                i += 3;
                continue;
            }
            if (content.startsWith("`", i) && !inCodeBlock) {
                inInlineCode = !inInlineCode;
                i += 1;
                continue;
            }

            if (inCodeBlock || inInlineCode) {
                i++;
                continue;
            }

            if (!planBlock) {
                if (content.startsWith("<implementation_plan>", i)) {
                    planBlock = { type: 'plan', startIdx: i, contentStartIdx: i + 21, closed: false };
                    activeBlock = planBlock;
                    i += 21;
                    continue;
                }
            }

            if (!taskListBlock) {
                if (content.startsWith("<task_list>", i)) {
                    taskListBlock = { type: 'taskList', startIdx: i, contentStartIdx: i + 11, closed: false };
                    activeBlock = taskListBlock;
                    i += 11;
                    continue;
                }
            }

            if (content.startsWith("<complete_task>", i)) {
                const block = { type: 'completeTask', startIdx: i, contentStartIdx: i + 15, closed: false };
                completeTaskBlocks.push(block);
                activeBlock = block;
                i += 15;
                continue;
            }

            if (content.startsWith("<tool_call", i)) {
                const startTagEnd = content.indexOf(">", i);
                if (startTagEnd !== -1) {
                    const startTag = content.substring(i, startTagEnd + 1);
                    const nameMatch = startTag.match(/name=["']([^"']+)["']/i);
                    const toolName = nameMatch ? nameMatch[1] : "";
                    const block = {
                        type: 'toolCall',
                        startIdx: i,
                        contentStartIdx: startTagEnd + 1,
                        closed: false,
                        name: toolName,
                        startTag: startTag
                    };
                    toolCallBlocks.push(block);
                    activeBlock = block;
                    i = startTagEnd + 1;
                    continue;
                }
            }

            i++;
        }

        if (activeBlock) {
            activeBlock.endIdx = len;
            activeBlock.contentEndIdx = len;
        }

        return {
            planBlock,
            taskListBlock,
            completeTaskBlocks,
            toolCallBlocks
        };
    }

    removeRanges(str, ranges) {
        const sorted = [...ranges].filter(r => r !== null && r !== undefined).sort((a, b) => b.startIdx - a.startIdx);
        let result = str;
        for (const r of sorted) {
            result = result.substring(0, r.startIdx) + result.substring(r.endIdx);
        }
        return result;
    }

    formatTaskList(tasks) {
        if (!tasks) return "";

        // 1. If it's already an array, convert it to markdown checklist.
        if (Array.isArray(tasks)) {
            return tasks.map(t => {
                const trimmed = String(t).trim();
                // Check if it already starts with checkbox bullet
                if (/^[-*]\s*\[[ xX]\]/.test(trimmed)) {
                    return trimmed;
                }
                // Check if it starts with bullet without checkbox
                if (/^[-*]\s+/.test(trimmed)) {
                    return trimmed.replace(/^([-*])\s+/, '$1 [ ] ');
                }
                return `- [ ] ${trimmed}`;
            }).join('\n');
        }

        // 2. If it's a string, see if it is a JSON array
        if (typeof tasks === 'string') {
            const trimmedTasks = tasks.trim();
            if (trimmedTasks.startsWith('[') && trimmedTasks.endsWith(']')) {
                try {
                    const parsed = JSON.parse(trimmedTasks);
                    if (Array.isArray(parsed)) {
                        return this.formatTaskList(parsed);
                    }
                } catch (e) {
                    // Not valid JSON, ignore and proceed
                }
            }

            // If it already has checkboxes, return it as-is
            if (trimmedTasks.includes('- [ ]') || trimmedTasks.includes('- [x]') || trimmedTasks.includes('- [X]') ||
                trimmedTasks.includes('* [ ]') || trimmedTasks.includes('* [x]') || trimmedTasks.includes('* [X]')) {
                return tasks;
            }

            // If it has bullet points without checkboxes, format them
            if (/^[-*]\s+/m.test(trimmedTasks)) {
                const lines = tasks.split('\n');
                return lines.map(line => {
                    const trimmedLine = line.trim();
                    if (/^[-*]\s+/.test(trimmedLine)) {
                        return trimmedLine.replace(/^([-*])\s+/, '$1 [ ] ');
                    }
                    if (trimmedLine.length > 0) {
                        return `- [ ] ${trimmedLine}`;
                    }
                    return line;
                }).join('\n');
            }

            // If it's just a multi-line string without bullets or checkboxes, turn it into checklist
            if (trimmedTasks.includes('\n')) {
                const lines = tasks.split('\n');
                return lines.map(line => {
                    const trimmedLine = line.trim();
                    if (trimmedLine.length > 0) {
                        return `- [ ] ${trimmedLine}`;
                    }
                    return line;
                }).join('\n');
            }
            
            // If it is a single-line string with no checkboxes/bullets, wrap it in checklist format
            if (trimmedTasks.length > 0) {
                return `- [ ] ${trimmedTasks}`;
            }
        }

        return tasks;
    }

    /**
     * Segments thought/reasoning text by code block boundaries and paragraph length limits
     * to avoid massive markdown re-renders during long thinking output.
     * @param {string} thinkContent 
     * @param {number} maxChunkLen 
     * @returns {string[]}
     */
    segmentThoughtContent(thinkContent, maxChunkLen = 3200) {
        if (!thinkContent) return [""];
        const segments = [];
        let currentStart = 0;
        let inCodeBlock = false;
        let i = 0;
        const len = thinkContent.length;

        while (i < len) {
            if (thinkContent.startsWith("```", i)) {
                if (inCodeBlock) {
                    i += 3;
                    if (thinkContent.startsWith("\n", i)) i++;
                    segments.push(thinkContent.substring(currentStart, i));
                    currentStart = i;
                    inCodeBlock = false;
                    continue;
                } else {
                    if (i > currentStart) {
                        segments.push(thinkContent.substring(currentStart, i));
                        currentStart = i;
                    }
                    inCodeBlock = true;
                    i += 3;
                    continue;
                }
            }

            if (!inCodeBlock) {
                const currentSegmentLength = i - currentStart;
                if (currentSegmentLength >= maxChunkLen && thinkContent[i] === '\n') {
                    i++;
                    segments.push(thinkContent.substring(currentStart, i));
                    currentStart = i;
                    continue;
                }
            }

            i++;
        }

        if (currentStart < len) {
            segments.push(thinkContent.substring(currentStart));
        }
        if (segments.length === 0) {
            segments.push("");
        }
        return segments;
    }

    /**
     * Renders a response segment incrementally into a container element,
     * maintaining internal thought segmentation without full element rebuilds.
     * @param {HTMLElement} containerDiv 
     * @param {string} content 
     * @param {Object} message 
     * @param {boolean} isNew 
     */
    renderResponseSegment(containerDiv, content, message, isNew = false, skipXml = null, session = null) {
        if (!containerDiv) return;

        const shouldSkip = this.shouldSkipXmlParsing(message, session, skipXml);
        const { thinkContent, bodyContent, isClosed } = this.extractThoughtAndBody(content, message, shouldSkip);

        // Check if an earlier sibling segment in this turn already hosts the thought block
        const parentTurn = containerDiv.parentElement;
        let thoughtBlockEl = containerDiv.querySelector('.thought-block');
        const externalThoughtBlock = parentTurn && !thoughtBlockEl ? parentTurn.querySelector('.thought-block') : null;

        if (externalThoughtBlock) {
            // Update closed status or duration on the turn's existing thought block if needed
            if (isClosed && !externalThoughtBlock.dataset.userToggled && externalThoughtBlock.hasAttribute('expanded')) {
                externalThoughtBlock.removeAttribute('expanded');
            }
            if (message && message.thoughtDurationMs !== undefined) {
                const thoughtSeconds = (message.thoughtDurationMs / 1000).toFixed(1);
                const headerSpan = externalThoughtBlock.querySelector('.thought-header span');
                const thinkLabel = `Thought Process (${thoughtSeconds}s)`;
                if (headerSpan && headerSpan.textContent !== thinkLabel) {
                    headerSpan.textContent = thinkLabel;
                    headerSpan.title = thinkLabel;
                }
            }
        }

        if (!externalThoughtBlock && (thinkContent || (message && message.isThinking))) {
            let thoughtSeconds = null;
            if (message && message.thoughtDurationMs !== undefined) {
                thoughtSeconds = (message.thoughtDurationMs / 1000).toFixed(1);
            }
            const thinkLabel = isClosed ? (thoughtSeconds ? `Thought Process (${thoughtSeconds}s)` : "Thought Process") : "Thinking...";
            const thinkSegments = this.segmentThoughtContent(thinkContent);

            if (!thoughtBlockEl) {
                containerDiv.innerHTML = "";
                thoughtBlockEl = document.createElement("div");
                thoughtBlockEl.className = "thought-block";
                if (!isClosed) {
                    thoughtBlockEl.setAttribute("expanded", "");
                }
                const thinkSegmentsHtml = thinkSegments.map(seg => `<div class="thought-segment">${this.aiManager.md.render(shouldSkip ? this.escapeFauxTags(seg) : seg)}</div>`).join('');
                thoughtBlockEl.innerHTML = `
                    <div class="thought-header" onclick="this.parentElement.dataset.userToggled = 'true'; this.parentElement.hasAttribute('expanded') ? this.parentElement.removeAttribute('expanded') : this.parentElement.setAttribute('expanded', '')">
                        <ui-icon>chevron_right</ui-icon>
                        <span class="thought-label" title="${this._escapeHtml(thinkLabel)}">${this._escapeHtml(thinkLabel)}</span>
                    </div>
                    <div class="thought-content">
                        ${thinkSegmentsHtml}
                    </div>
                `;
                containerDiv.appendChild(thoughtBlockEl);
                const tc = thoughtBlockEl.querySelector('.thought-content');
                if (tc) {
                    tc.finalizedCount = Math.max(0, thinkSegments.length - 1);
                    tc.activeSegmentDiv = tc.lastElementChild;
                }
            } else {
                // Update existing thought block incrementally
                const headerSpan = thoughtBlockEl.querySelector('.thought-header span');
                if (headerSpan && headerSpan.textContent !== thinkLabel) {
                    headerSpan.textContent = thinkLabel;
                    headerSpan.title = thinkLabel;
                }

                if (isClosed && !thoughtBlockEl.dataset.userToggled) {
                    thoughtBlockEl.removeAttribute('expanded');
                }

                const tc = thoughtBlockEl.querySelector('.thought-content');
                if (tc) {
                    tc.finalizedCount = tc.finalizedCount || 0;
                    while (thinkSegments.length > tc.finalizedCount + 1) {
                        const finalizedText = thinkSegments[tc.finalizedCount];
                        if (tc.activeSegmentDiv) {
                            tc.activeSegmentDiv.innerHTML = this.aiManager.md.render(shouldSkip ? this.escapeFauxTags(finalizedText) : finalizedText);
                        } else {
                            const newDiv = document.createElement("div");
                            newDiv.className = "thought-segment";
                            newDiv.innerHTML = this.aiManager.md.render(shouldSkip ? this.escapeFauxTags(finalizedText) : finalizedText);
                            tc.append(newDiv);
                        }
                        tc.finalizedCount++;
                        tc.activeSegmentDiv = document.createElement("div");
                        tc.activeSegmentDiv.className = "thought-segment";
                        tc.append(tc.activeSegmentDiv);
                    }

                    if (!tc.activeSegmentDiv) {
                        tc.activeSegmentDiv = document.createElement("div");
                        tc.activeSegmentDiv.className = "thought-segment";
                        tc.append(tc.activeSegmentDiv);
                    }

                    const activeText = thinkSegments[thinkSegments.length - 1];
                    tc.activeSegmentDiv.innerHTML = this.aiManager.md.render(shouldSkip ? this.escapeFauxTags(activeText) : activeText);
                }
            }

            // Render non-thought body content and tool cards into bodyWrapper ONLY IF thought block is closed or tool calls exist or bodyContent has length
            if (isClosed || (message && message.toolCalls && message.toolCalls.length > 0) || bodyContent.length > 0) {
                let bodyWrapper = containerDiv.querySelector('.segment-body-wrapper');
                if (!bodyWrapper) {
                    bodyWrapper = document.createElement("div");
                    bodyWrapper.className = "segment-body-wrapper";
                    containerDiv.appendChild(bodyWrapper);
                }
                const currentBodySig = `${bodyContent.length}_${(message?.toolCalls || []).map(tc => `${tc.name || tc.functionCall?.name}:${JSON.stringify(tc.args || tc.functionCall?.args || '').length}`).join(';')}`;
                if (bodyWrapper.dataset.renderSig !== currentBodySig) {
                    bodyWrapper.dataset.renderSig = currentBodySig;
                    let bodyHtml = "";
                    if (message && message.toolCalls && message.toolCalls.length > 0) {
                        const cleanContent = shouldSkip ? bodyContent : bodyContent
                            .replace(/<tool_call\s+name=["']([^"']+)["']\s*>[\s\S]*?<\/tool_call>/gi, '')
                            .replace(/<tool_call[\s\S]*?>/gi, '')
                            .replace(/<\/tool_call>/gi, '')
                            .trim();
                        if (cleanContent) {
                            bodyHtml += this.aiManager.md.render(shouldSkip ? this.escapeFauxTags(cleanContent) : cleanContent);
                        }
                        for (let tcIdx = 0; tcIdx < message.toolCalls.length; tcIdx++) {
                            const tc = message.toolCalls[tcIdx];
                            const callObj = tc.functionCall || tc;
                            const toolName = callObj.name || tc.name || "";
                            let args = callObj.args || callObj.arguments || {};
                            if (typeof args === 'string') {
                                try { args = JSON.parse(args); } catch(e) { args = {}; }
                            }
                            bodyHtml += this._renderSingleToolCallCard(toolName, args, tc, tcIdx, message, session);
                        }
                    } else if (bodyContent.length > 0) {
                        bodyHtml = this.aiManager.md.render(shouldSkip ? this.escapeFauxTags(bodyContent) : bodyContent);
                    }
                    bodyWrapper.innerHTML = bodyHtml;
                }
            }
        } else {
            const currentContentSig = `${bodyContent.length}_${(message?.toolCalls || []).map(tc => `${tc.name || tc.functionCall?.name}:${JSON.stringify(tc.args || tc.functionCall?.args || '').length}`).join(';')}`;
            if (containerDiv.dataset.renderSig !== currentContentSig) {
                containerDiv.dataset.renderSig = currentContentSig;
                const nonThoughtMessage = (message && (message.thought || message.isThinking))
                    ? { ...message, thought: "", isThinking: false }
                    : message;
                // Chips are applied once on the finalized render (see _createMessageElement /
                // _renderWithFileChips), not here â running the pass per streaming tick would
                // risk chipifying partial paths mid-token and add a template parse per token.
                containerDiv.innerHTML = this.renderResponseContent(bodyContent, nonThoughtMessage, isNew, shouldSkip, session);
            }
        }
    }

    segmentContent(content, skipXml = false) {
        if (!content) return [""];
        const segments = [];
        let currentStart = 0;
        let inCodeBlock = false;
        let inXmlBlock = false;
        let activeXmlTag = "";
        
        let i = 0;
        const len = content.length;
        
        while (i < len) {
            if (!inCodeBlock && !skipXml) {
                if (!inXmlBlock) {
                    for (const tag of ["tool_call", "implementation_plan", "task_list", "complete_task"]) {
                        if (content.startsWith(`<${tag}`, i)) {
                            inXmlBlock = true;
                            activeXmlTag = tag;
                            break;
                        }
                    }
                } else {
                    if (content.startsWith(`</${activeXmlTag}>`, i)) {
                        i += activeXmlTag.length + 3;
                        inXmlBlock = false;
                        activeXmlTag = "";
                        continue;
                    }
                }
            }

            if (!inCodeBlock && !inXmlBlock && !skipXml) {
                for (const closeTag of ["</thought>", "</think>", "</thinking>", "<|channel>"]) {
                    if (content.startsWith(closeTag, i)) {
                        const endIdx = i + closeTag.length;
                        segments.push(content.substring(currentStart, endIdx));
                        currentStart = endIdx;
                        i = endIdx;
                        break;
                    }
                }
            }

            if (!inXmlBlock && content.startsWith("```", i)) {
                if (inCodeBlock) {
                    i += 3;
                    if (content.startsWith("\n", i)) i++;
                    segments.push(content.substring(currentStart, i));
                    currentStart = i;
                    inCodeBlock = false;
                    continue;
                } else {
                    if (i > currentStart) {
                        segments.push(content.substring(currentStart, i));
                        currentStart = i;
                    }
                    inCodeBlock = true;
                    i += 3;
                    continue;
                }
            }

            if (!inCodeBlock && !inXmlBlock) {
                const currentSegmentLength = i - currentStart;
                if (currentSegmentLength >= 3200 && content[i] === '\n') {
                    i++;
                    segments.push(content.substring(currentStart, i));
                    currentStart = i;
                    continue;
                }
            }

            i++;
        }

        if (currentStart < len) {
            segments.push(content.substring(currentStart));
        }
        if (segments.length === 0) {
            segments.push("");
        }
        return segments;
    }
}

