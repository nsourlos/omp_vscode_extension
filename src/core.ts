/** VS Code-free modules, bundled separately so they can be tested with plain Node. */
export { OmpAgent, bunCertificateProblem, bunVersion, ompBun, ompSavedToken, resolveOmpCommand, versionAtLeast } from "./omp/agent";
export {
	addMcpServerToFile,
	addSavedLogins,
	ensureMcpConfigFile,
	failedMcpServers,
	loadMcpServers,
	mcpConfigFiles,
	mcpServerNameProblem,
	splitCommandLine,
	suggestMcpServerName,
} from "./omp/mcp";
export {
	codeOfToolInput,
	commandParts,
	fileChangeWarning,
	isReadOnlyCommand,
	parseApprovalMessage,
	rejectedCommandMessage,
	forMatching,
	readScope,
	rejectionMessage,
	searchesSecrets,
	urlsIn,
	PREFER_EDIT_TOOL_PROMPT,
} from "./omp/policy";
export { applyDecisions, describeHunk, diffFile, splitLines } from "./review/hunks";
export { RpcError } from "./acp/rpc";
export { completeInFolder, gitStagePaths, mentionsIn, rankMentions, splitMentionQuery } from "./mentions";
export { mergeChunk } from "./chatHistory";
export { BackgroundWatch } from "./omp/background";
export { autoDecision, dangerOf, inlinePython, namesSecret, pythonWrites, unreadableShell } from "./omp/rules";
export { SessionFileReader, SessionTracker, findSessionFile, ownTurnJobs, ownTurnStopReason, ownTurnUpdates } from "./omp/sessionLog";
export { newTabState, readTabState, tabStateAfter, unsentFiles, unsentText } from "./tabState";
export { chatsToShow, continuedIn, forgetDeleted, otherFolderChats } from "./savedChats";
export {
	attachedChipOf,
	chipOf,
	decodeText,
	estimateTokens,
	imageMimeType,
	isChipThumbnail,
	prepareAttachment,
	promptBlocks,
	removeStaleCopies,
	textTokenBudget,
	wrapAttachment,
	DEFAULT_TEXT_TOKEN_BUDGET,
	MAX_IMAGE_BYTES,
	MAX_TEXT_BYTES,
} from "./attachments";
