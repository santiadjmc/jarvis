import type { z } from "zod";
import type * as C from "./client.schemas";
import type * as S from "./server.schemas";

export type ClientMessage = z.input<typeof C.ClientMessageSchema>;
export type ValidatedClientMessage = z.output<typeof C.ClientMessageSchema>;
export type ClientMessageType = ClientMessage["type"];

export type ChatMessage = z.input<typeof C.ChatMessageSchema>;
export type VoiceMessage = z.input<typeof C.VoiceMessageSchema>;
export type ToolResponseMessage = z.input<typeof C.ToolResponseMessageSchema>;
export type DeviceHelloMessage = z.input<typeof C.DeviceHelloMessageSchema>;
export type ToolExecuteResultMessage = z.input<typeof C.ToolExecuteResultMessageSchema>;
export type SpeakMessage = z.input<typeof C.SpeakMessageSchema>;
export type CancelMessage = z.input<typeof C.CancelMessageSchema>;
export type SubagentCancelMessage = z.input<typeof C.SubagentCancelMessageSchema>;
export type SubagentListMessage = z.input<typeof C.SubagentListMessageSchema>;
export type ModelsProvidersMessage = z.input<typeof C.ModelsProvidersMessageSchema>;
export type ModelsListMessage = z.input<typeof C.ModelsListMessageSchema>;
export type ModelsRolesMessage = z.input<typeof C.ModelsRolesMessageSchema>;
export type ModelSelectMessage = z.input<typeof C.ModelSelectMessageSchema>;
export type ModelsSetRoleMessage = z.input<typeof C.ModelsSetRoleMessageSchema>;
export type PingMessage = z.input<typeof C.PingMessageSchema>;
export type ConfigMessage = z.input<typeof C.ConfigMessageSchema>;
export type SessionsListMessage = z.input<typeof C.SessionsListMessageSchema>;
export type HistoryGetMessage = z.input<typeof C.HistoryGetMessageSchema>;
export type SessionRenameMessage = z.input<typeof C.SessionRenameMessageSchema>;
export type SessionDeleteMessage = z.input<typeof C.SessionDeleteMessageSchema>;

export type ModelRole = z.infer<typeof C.ModelRoleSchema>;
export type SubagentStatus = z.infer<typeof C.SubagentStatusSchema>;

export type ServerMessage = z.infer<typeof S.ServerMessageSchema>;
export type ServerMessageType = ServerMessage["type"];
export type ServerMessageOf<T extends ServerMessageType> = Extract<ServerMessage, { type: T }>;

export type ConnectedMessage = z.infer<typeof S.ConnectedMessageSchema>;
export type TokenMessage = z.infer<typeof S.TokenMessageSchema>;
export type StreamEndMessage = z.infer<typeof S.StreamEndMessageSchema>;
export type StatusMessage = z.infer<typeof S.StatusMessageSchema>;
export type ToolCallMessage = z.infer<typeof S.ToolCallMessageSchema>;
export type ToolResultMessage = z.infer<typeof S.ToolResultMessageSchema>;
export type VoiceResponseMessage = z.infer<typeof S.VoiceResponseMessageSchema>;
export type ErrorMessage = z.infer<typeof S.ErrorMessageSchema>;
export type PongMessage = z.infer<typeof S.PongMessageSchema>;
export type ConfigResponseMessage = z.infer<typeof S.ConfigResponseMessageSchema>;
export type GoogleAccountStatusMessage = z.infer<typeof S.GoogleAccountStatusMessageSchema>;
export type SubagentEventMessage = z.infer<typeof S.SubagentEventMessageSchema>;
export type SubagentListResponseMessage = z.infer<typeof S.SubagentListResponseMessageSchema>;
export type ModelsProvidersResponseMessage = z.infer<typeof S.ModelsProvidersResponseMessageSchema>;
export type ModelsListResponseMessage = z.infer<typeof S.ModelsListResponseMessageSchema>;
export type ModelsRolesResponseMessage = z.infer<typeof S.ModelsRolesResponseMessageSchema>;
export type ModelSelectResponseMessage = z.infer<typeof S.ModelSelectResponseMessageSchema>;
export type ModelsSetRoleResponseMessage = z.infer<typeof S.ModelsSetRoleResponseMessageSchema>;
export type SessionsListResultMessage = z.infer<typeof S.SessionsListResultMessageSchema>;
export type HistoryResultMessage = z.infer<typeof S.HistoryResultMessageSchema>;
export type SessionRenameResultMessage = z.infer<typeof S.SessionRenameResultMessageSchema>;
export type SessionDeleteResultMessage = z.infer<typeof S.SessionDeleteResultMessageSchema>;
export type SessionUpdatedMessage = z.infer<typeof S.SessionUpdatedMessageSchema>;

export type SessionSummary = z.infer<typeof S.SessionSummarySchema>;
export type HistoryMessage = z.infer<typeof S.HistoryMessageSchema>;
export type HistoryToolCall = z.infer<typeof S.HistoryToolCallSchema>;
export type TokenUsage = z.infer<typeof S.TokenUsageSchema>;
export type SubagentRunSummary = z.infer<typeof S.SubagentRunSummarySchema>;
export type ProviderHealthState = z.infer<typeof S.ProviderHealthStateSchema>;
export type ProviderInfo = z.infer<typeof S.ProviderInfoSchema>;
export type ModelInfo = z.infer<typeof S.ModelInfoSchema>;
export type RoleAssignments = z.infer<typeof S.RoleAssignmentsSchema>;
