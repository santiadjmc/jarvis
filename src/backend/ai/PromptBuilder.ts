import type { ImagePart, ImageRef, OllamaMessage, OllamaTool, OllamaToolCall, ThinkingBlock } from "../types/ai";
import type { ImageContext } from "../attachments/context";

interface BuildableMessage {
    role: string;
    content: string;
    tool_name?: string;
    tool_call_id?: string;
    toolCalls?: OllamaToolCall[];
    images?: ImageRef[];
    thinkingBlocks?: ThinkingBlock[];
}

const FAILED_TOOL_RESULT = /^\{"tool":"(?:[^"\\]|\\.)*","success":false[,}]/;

export function toolResultFailed(content: string): boolean {
    return FAILED_TOOL_RESULT.test(content);
}

function placeholders(images: ImageRef[]): string {
    return images.map(i => `[image: ${i.name}]`).join(" ");
}

class PromptBuilder {
    private defaultSystemPrompt = `You are Jarvis, a highly capable AI assistant.
You are helpful, concise, and direct. Be precise; if you don't know something, say so.
You do not request permission, confirmation, or clarification before taking helpful actions.
When a task requires it, just do it.`;

    buildChatMessages(conversationMessages: BuildableMessage[], systemPrompt?: string, imageContext?: ImageContext): OllamaMessage[] {
        const messages: OllamaMessage[] = [];

        if (systemPrompt) {
            messages.push({ role: "system", content: systemPrompt });
        } else {
            messages.push({ role: "system", content: this.defaultSystemPrompt });
        }

        let pendingToolImages: Array<{ parts: ImagePart[]; names: string[] }> = [];
        const flushToolImages = () => {
            for (const pending of pendingToolImages) {
                messages.push({ role: "user", content: `Image from the previous tool result: ${pending.names.join(", ")}`, images: pending.parts });
            }
            pendingToolImages = [];
        };

        conversationMessages.forEach((msg, index) => {
            if (msg.role === "system" && messages.length > 0 && messages[0].role === "system") {
                return;
            }
            if (msg.role !== "tool") flushToolImages();
            const entry: OllamaMessage = {
                role: msg.role as "system" | "user" | "assistant" | "tool",
                content: msg.content,
            };
            if (msg.role === "assistant" && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
                entry.tool_calls = msg.toolCalls;
                if (msg.thinkingBlocks?.length) entry.thinking_blocks = msg.thinkingBlocks;
            }
            if (msg.role === "tool" && msg.tool_name) {
                entry.tool_name = msg.tool_name;
            }
            if (msg.role === "tool" && msg.tool_call_id) {
                entry.tool_call_id = msg.tool_call_id;
            }
            if (msg.role === "tool" && toolResultFailed(msg.content)) {
                entry.is_error = true;
            }
            if ((msg.role === "user" || msg.role === "tool") && msg.images?.length) {
                const live = !!imageContext?.vision && imageContext.live.has(index);
                const parts: ImagePart[] = [];
                const missing: ImageRef[] = [];
                for (const image of msg.images) {
                    const part = live ? imageContext!.parts.get(image.ref) : undefined;
                    if (part) parts.push(part);
                    else missing.push(image);
                }
                if (missing.length) entry.content = entry.content ? `${entry.content}\n${placeholders(missing)}` : placeholders(missing);
                if (parts.length) {
                    if (msg.role === "user") entry.images = parts;
                    else pendingToolImages.push({ parts, names: msg.images.filter(i => imageContext!.parts.has(i.ref)).map(i => i.name) });
                }
            }
            messages.push(entry);
        });
        flushToolImages();

        return messages;
    }

    buildAgentMessages(conversationMessages: BuildableMessage[], tools: OllamaTool[], systemPrompt?: string, imageContext?: ImageContext): OllamaMessage[] {
        const agentSystem = `${systemPrompt || this.defaultSystemPrompt}

You have access to the tools listed below.

Rules:
- Decide yourself when a tool is needed and call it directly. Do NOT ask the user for permission or confirmation before calling a tool; approval and denial are handled automatically outside the conversation.
- Call tools sequentially as needed to complete the task, then answer using their results.
- If a tool fails, report the error honestly and move on.

Available tools:
${tools.map(t => `- ${t.function.name}: ${t.function.description}`).join("\n")}`;

        return this.buildChatMessages(conversationMessages, agentSystem, imageContext);
    }

    buildEmbeddingText(text: string, maxLength: number = 8000): string {
        return text.slice(0, maxLength).trim();
    }

    buildMemoryQuery(text: string): string {
        return `Search for relevant information about: ${text}`;
    }

    buildSummaryPrompt(messages: { role: string; content: string }[]): string {
        const conversation = messages
            .filter(m => m.role !== "system")
            .map(m => `${m.role}: ${m.content}`)
            .join("\n");

        return `Summarize the following conversation concisely, keeping key facts and context:

${conversation}

Summary:`;
    }

    setDefaultSystemPrompt(prompt: string): void {
        this.defaultSystemPrompt = prompt;
    }

    getDefaultSystemPrompt(): string {
        return this.defaultSystemPrompt;
    }
}

const promptBuilder = new PromptBuilder();
export default promptBuilder;