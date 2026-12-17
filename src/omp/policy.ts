/** Plain-logic rules shared by the extension: prompts, shell heuristics, agent-facing messages. */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { describeHunk, type Hunk } from "../review/hunks";

/** Appended to omp's system prompt when `omp.preferEditTool` is on. */
export const PREFER_EDIT_TOOL_PROMPT = [
	"File changes in this session are reviewed by the user in VS Code.",
	"Always create or modify files with your edit tool (or write, for brand-new files).",
	"Never change files through shell commands: no sed -i, perl -i, echo/cat/printf redirection, tee, heredocs, or scripts that write files.",
	"Use the shell only for running, building, testing and inspecting.",
	"The user reviews each edit as a diff, change by change, and may accept only some changes.",
	"If an edit result says changes were rejected, treat them as not wanted: do not ask why, do not re-apply them, and continue with the rest of the task; read the file again before editing it further.",
].join(" ");

/** Commands that probably modify files, and so would skip the diff review. */
const FILE_CHANGING_PATTERNS: { pattern: RegExp; label: string }[] = [
	{ pattern: /\bsed\b[^|;&]*\s(-[a-zA-Z]*i|--in-place)/, label: "sed -i" },
	{ pattern: /\bperl\b[^|;&]*\s-[a-zA-Z]*i/, label: "perl -i" },
	{ pattern: /(^|[^0-9&<>-])>>?\s*(?!&|\/dev\/null)[^\s&|;]/, label: "output redirection (>)" },
	{ pattern: /\btee\b/, label: "tee" },
	{ pattern: /<<-?\s*['"]?\w+/, label: "heredoc" },
	{ pattern: /(^|[\s;&|(])(rm|mv|cp|touch|truncate|rmdir|mkdir|ln|chmod|chown|dd|unzip)\b/, label: "file command" },
	{ pattern: /(^|[;&|(]\s*)install\s/, label: "file command" },
	{ pattern: /\btar\s+(-?[a-zA-Z]*x|[^|;&]*--extract)/, label: "tar extract" },
	{ pattern: /\bgit\s+(checkout|restore|reset|apply|am|stash|clean|mv|rm|merge|rebase|cherry-pick|revert|pull)\b/, label: "git command that changes files" },
	{ pattern: /\bpatch\b/, label: "patch" },
	{ pattern: /\b(python3?|node|ruby|bun|deno)\b[^|;&]*\s-(c|e)\b/, label: "inline script" },
];

/** Returns why a shell command looks like it changes files, or undefined. */
export function fileChangeWarning(command: string): string | undefined {
	const hits = FILE_CHANGING_PATTERNS.filter(({ pattern }) => pattern.test(command)).map(({ label }) => label);
	if (hits.length === 0) return undefined;
	return `This command may change files without a diff review (${[...new Set(hits)].join(", ")}).`;
}

/**
 * Commands that only read or navigate; anything not listed here is never auto-allowed. Not git:
 * even `git status` reads the repository settings of the folder it runs in (omp can pick that folder
 * with its `cwd` option, or a `cd` before it in the command), and a planted repository's settings
 * (core.fsmonitor, diff.external) run programs.
 */
const READ_ONLY_COMMANDS = new Set([
	...["cd", "pwd", "ls", "cat", "head", "tail", "wc", "grep", "rg", "find", "echo"],
	// Text tools: read files (or the pipe) and write only to the screen, except as WRITES_ANYWAY says.
	...["cut", "sort", "uniq", "tr", "nl", "rev", "tac", "paste", "column", "comm", "join", "fold", "strings", "od", "hexdump", "xxd", "jq"],
	...["diff", "cmp", "stat", "file", "du", "df", "tree", "basename", "dirname", "realpath", "readlink", "which", "md5sum", "shasum", "sha256sum"],
	...["date", "whoami", "uname", "hostname", "ps", "pgrep", "seq", "printf"],
]);
/** Programs whose arguments name no file they read: not judged as paths (see readScope). */
const NO_PATH_ARGS = new Set(["echo", "pwd", "printf", "seq", "date", "whoami", "uname", "hostname", "ps", "pgrep", "tr", "which"]);
/** Options that make an otherwise read-only command write files or run another program. */
const WRITING_FLAGS = /^(-exec|-execdir|-ok|-okdir|-delete|-fprint\w*|-fls)$/;
/** ripgrep options that start other programs: a preprocessor, a hostname helper, decompressors (-z). */
const RG_RUNS_PROGRAMS = /^(--pre|--hostname-bin|--search-zip)(=.*)?$|^-[a-zA-Z]*z/;
/** Redirections that only discard output or merge it into the pipe. */
const HARMLESS_REDIRECT = /^(\d|&)?>>?\s*\/dev\/null$|^\d>&\d$/;

/** Unquoted characters that make bash expand a word into other words (globs and braces). */
const EXPANDING = new Set(["*", "?", "[", "{"]);

/**
 * Splits a shell command into its simple commands (by ;, &&, ||, |, newlines), each as a list of
 * words, honouring quotes and backslashes. Returns undefined for anything it will not judge:
 * command substitution, variables, subshells, backgrounding, here-docs, a redirection other than
 * to /dev/null, or a glob or brace that could expand into an option (one not anchored by a
 * leading path or name, like `*.ts` or `{-delete,-print}`, rather than `src/*.ts`).
 */
function splitCommand(command: string): string[][] | undefined {
	const commands: string[][] = [[]];
	let word = "";
	let inWord = false;
	let quote: "'" | '"' | undefined;
	/** The word may expand, and what it starts with could become an option after expansion. */
	let expands = false;
	let unanchored = false;
	let refused = false;
	const addToWord = (c: string, expanding = false) => {
		if (word === "") unanchored = expanding || c === "-";
		if (expanding) expands = true;
		word += c;
		inWord = true;
	};
	const endWord = () => {
		if (expands && unanchored) refused = true;
		if (inWord) commands.at(-1)!.push(word);
		word = "";
		inWord = false;
		expands = false;
		unanchored = false;
	};
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		if (quote === "'") {
			if (c === "'") quote = undefined;
			else addToWord(c);
			continue;
		}
		// A comment, as bash reads one: from a # that starts a word to the end of the line (omp's notes to itself).
		if (c === "#" && quote === undefined && !inWord) {
			const end = command.indexOf("\n", i);
			i = (end === -1 ? command.length : end) - 1;
			continue;
		}
		// Command substitution runs another command; a variable's value (even ${IFS}) is not known here.
		if (c === "`" || c === "$") return undefined;
		if (c === "\\") {
			// A line continuation: bash deletes it and joins the word ("-ex\<newline>ec" is -exec).
			if (command[i + 1] === "\n" || command[i + 1] === "\r") return undefined;
			addToWord(command[++i] ?? "");
			continue;
		}
		if (quote === '"') {
			if (c === '"') quote = undefined;
			else addToWord(c);
			continue;
		}
		if (c === "(" || c === ")") return undefined; // subshells and extended globs
		if (c === "'" || c === '"') {
			quote = c;
			inWord = true;
		} else if (c === " " || c === "\t") {
			endWord();
		} else if (c === ";" || c === "\n" || c === "|" || c === "&") {
			const pair = command.slice(i, i + 2);
			if (c === "&" && pair !== "&&" && !/^&>/.test(pair)) return undefined; // backgrounding
			if (c === "&" && pair !== "&&") {
				addToWord(c); // part of "&>/dev/null"
				continue;
			}
			endWord();
			if (pair === "&&" || pair === "||") i++;
			commands.push([]);
		} else if (c === ">" || c === "<") {
			if (c === "<") return undefined; // input redirection and here-docs: not judged
			// The target ends where the word does, or at a ; | & right after it ("2>/dev/null;", "2>&1;").
			const target = /^>>?\s*(&\d|[^\s;|&]+)/.exec(command.slice(i))?.[0];
			if (!target) return undefined; // nothing to redirect to: not valid shell
			const redirect = (inWord ? word : "") + target;
			if (!HARMLESS_REDIRECT.test(redirect.replace(/\s+/g, ""))) return undefined;
			word = "";
			inWord = false;
			expands = false;
			unanchored = false;
			i += target.length - 1;
		} else {
			addToWord(c, EXPANDING.has(c));
		}
	}
	if (quote) return undefined;
	endWord();
	if (refused) return undefined;
	return commands.filter(words => words.length > 0);
}

/** True when every part of a shell command only reads or navigates (see READ_ONLY_COMMANDS). */
export function isReadOnlyCommand(command: string): boolean {
	return commandParts(command)?.every(part => part.readOnly) ?? false;
}

/**
 * Each simple command's program, and whether that part only reads or navigates (see
 * READ_ONLY_COMMANDS); undefined when the command can't be judged (see splitCommand).
 */
export function commandParts(command: string): { name: string; readOnly: boolean }[] | undefined {
	const commands = splitCommand(command);
	if (!commands || commands.length === 0) return undefined;
	return commands.map(words => ({ name: words[0], readOnly: isReadOnlyPart(words) }));
}

/** Folders and files of keys, tokens and passwords: reading one always asks, wherever it is. */
export const SENSITIVE_FOLDER = /(^|\/)(\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.azure|\.password-store|\.config\/(gh|gcloud)|Library\/Keychains)(\/|$)/i;
export const SENSITIVE_FILE =
	/(^|\/)(\.env(\.(?!(example|sample|template|dist)$)[^/]+)?|[^/]*\.(pem|key|p12|pfx|keychain-db)|id_(rsa|dsa|ecdsa|ed25519)|\.netrc|\.npmrc|\.pypirc|\.git-credentials)$/i;
/** In a word bash expands (a glob or brace), anything that might match one of those, or a hidden file. */
export const MAYBE_SENSITIVE = /\.(env|ssh|aws|gnupg|kube|docker|azure|netrc|npmrc|pypirc|pem|key|p12|pfx)|id_|credential|keychain|password|(^|\/)\.[^/]*[*?[{]/i;
/** The secrets in a home folder, which a recursive search of any folder holding them reads. */
const HOME_SECRETS = [".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".password-store", ".config/gh", ".config/gcloud", "Library/Keychains", ".netrc", ".npmrc", ".pypirc", ".git-credentials"];

/** Options that make a read-only program follow links, so it may read past the folder it was given. */
function followsLinks(name: string, arg: string): boolean {
	if (name === "grep") return arg === "--dereference-recursive" || /^-[a-zA-Z]*R/.test(arg);
	if (name === "rg") return arg === "--follow" || /^-[a-zA-Z]*L/.test(arg);
	if (name === "find") return arg === "-L" || arg === "-follow";
	if (name === "ls") return /^-[a-zA-Z]*L/.test(arg) || arg === "--dereference";
	return false;
}

/** The path with its links resolved, as far as it exists (the rest is kept as written). */
function realPath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		const parent = dirname(path);
		return parent === path ? path : join(realPath(parent), basename(path));
	}
}

/** `path` is `folder` or inside it. */
/** A path with `/` between its parts, as the secret patterns are written: on Windows, real paths use `\\`. */
export function forMatching(path: string, separator = sep): string {
	return separator === "\\" ? path.replaceAll("\\", "/") : path;
}

function within(path: string, folder: string): boolean {
	return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

/** A search of this folder (relative to `folder`, or under ~) would read secrets: it holds the home folder's keys and tokens. */
export function searchesSecrets(path: string, folder: string, home = homedir()): boolean {
	const expanded = path === "~" || path.startsWith("~/") ? home + path.slice(1) : path;
	const searched = realPath(resolve(folder, expanded));
	const realHome = realPath(home);
	return HOME_SECRETS.some(secret => within(join(realHome, secret), searched));
}

export interface ReadScope {
	/** Every path the read-only parts read is inside the folder. */
	inside: boolean;
	/** A read-only part reads a secret (a key, token or password file or folder), or may. */
	sensitive: boolean;
}

/**
 * Where a command's read-only parts read, compared with `folder`. omp starts each command in the
 * session folder (or the folder of its `cwd` option): a `cd` in an earlier command does not carry
 * over, and one in this command moves the parts after it. Every argument that may be a path is
 * judged as one, so a search pattern like "/etc" makes the command ask, never the reverse.
 * Undefined when the command can't be judged (see splitCommand).
 */
export function readScope(command: string, folder: string, cwd?: string, home = homedir()): ReadScope | undefined {
	const commands = splitCommand(command);
	if (!commands) return undefined;
	const root = realPath(folder);
	const realHome = realPath(home);
	/** The folder the next part runs in; undefined after a `cd` that can't be followed. */
	let dir: string | undefined = resolve(folder, cwd ?? ".");
	let inside = true;
	let sensitive = false;
	/** The absolute path a word names, or undefined when it can't be told (`~user`, or after `cd -`). */
	const pathOf = (word: string): string | undefined => {
		const expanded = word === "~" || word.startsWith("~/") ? home + word.slice(1) : word;
		if (expanded.startsWith("~") || (dir === undefined && !isAbsolute(expanded))) return undefined;
		return realPath(resolve(dir ?? "/", expanded));
	};
	const read = (typed: string, recursive: boolean): void => {
		const word = forMatching(typed);
		if (SENSITIVE_FOLDER.test(word) || SENSITIVE_FILE.test(word) || (/[*?[{]/.test(word) && MAYBE_SENSITIVE.test(word))) sensitive = true;
		const path = pathOf(typed);
		if (path === undefined) {
			inside = false;
			return;
		}
		if (!within(path, root)) inside = false;
		if (SENSITIVE_FOLDER.test(forMatching(path)) || SENSITIVE_FILE.test(forMatching(path))) sensitive = true;
		if (recursive && HOME_SECRETS.some(secret => within(join(realHome, secret), path))) sensitive = true;
	};
	for (const [name, ...args] of commands) {
		if (name === "cd") {
			const target = args.find(arg => arg !== "--") ?? "~";
			dir = target === "-" ? undefined : pathOf(target);
			continue;
		}
		if (!READ_ONLY_COMMANDS.has(name) || NO_PATH_ARGS.has(name)) continue;
		// rg searches folders, as grep does with -r. With no path given, a part reads the folder it
		// runs in (`ls`, `find`, `rg`), so that folder counts as read too.
		// diff -r compares (and prints) whole folders.
		const recursive =
			name === "rg" ||
			(name === "grep" && args.some(arg => /^-[a-zA-Z]*[rR]/.test(arg) || /^--(recursive|dereference-recursive)$/.test(arg))) ||
			(name === "diff" && args.some(arg => (/^-[a-zA-Z]*r/.test(arg) && !arg.startsWith("--")) || isLongOption(arg, "--recursive")));
		read(".", recursive);
		// jq's first word is its filter (".[] | .name"), not a file, unless the filter comes from one (-f).
		const filter = name === "jq" && !args.some(arg => arg === "-f" || arg === "--from-file") ? args.find(arg => !arg.startsWith("-")) : undefined;
		for (const arg of args) {
			if (arg === filter) continue;
			if (followsLinks(name, arg)) inside = false;
			if (!arg.startsWith("-")) read(arg, recursive);
			else if (arg.includes("=")) read(arg.slice(arg.indexOf("=") + 1), recursive);
			else if (/[/~\\]/.test(arg)) {
				// A value stuck to a short option ("-f/etc/x") is not judged.
				inside = false;
				if (SENSITIVE_FOLDER.test(forMatching(arg)) || MAYBE_SENSITIVE.test(arg)) sensitive = true;
			}
		}
	}
	return { inside, sensitive };
}

function isReadOnlyPart([name, ...args]: string[]): boolean {
	if (!READ_ONLY_COMMANDS.has(name)) return false; // also rules out "VAR=x cmd" and paths to programs
	if (name === "rg" && args.some(arg => RG_RUNS_PROGRAMS.test(arg))) return false;
	if (args.some(arg => WRITING_FLAGS.test(arg))) return false;
	return !writesAnyway(name, args);
}

/** The ways a program on the read-only list writes a file, runs another program, or changes the system. */
/**
 * `arg` gives this long option: in full, with a value (`--output=x`), or shortened (`--out=x`), as
 * GNU tools take any abbreviation that names only one of their options.
 */
function isLongOption(arg: string, option: string): boolean {
	const given = arg.split("=")[0];
	return given.length > 2 && option.startsWith(given) && given.startsWith(option.startsWith("--") ? "--" : "-");
}

function writesAnyway(name: string, args: string[]): boolean {
	const named = args.filter(arg => !arg.startsWith("-") || arg === "-"); // files (and option values, to be safe)
	const short = (letters: string) => args.some(arg => new RegExp(`^-[a-zA-Z]*[${letters}]`).test(arg) && !arg.startsWith("--"));
	const long = (...options: string[]) => args.some(arg => options.some(option => isLongOption(arg, option)));
	/** Words that aren't the value of the option before them (`-o pid,user`, `-d yesterday`). */
	const unlessValueOf = (takesValue: RegExp) => args.filter((arg, i) => i === 0 || !takesValue.test(args[i - 1]));
	switch (name) {
		case "ps": // -E (macOS) and the e flag (ps e, ps auxeww) print each program's environment, where tokens often are
			return short("E") || unlessValueOf(/^-[a-zA-Z]*[oOpPuUgGtTCq]$/).some(arg => /^[a-zA-Z]*e[a-zA-Z]*$/.test(arg));
		case "sort": // -o FILE writes it; a compress program is run
			return short("o") || long("--output", "--compress-program");
		case "uniq": // uniq IN OUT writes OUT
			return named.length > 1;
		case "xxd": // xxd IN OUT writes OUT; -r turns a dump back into a file
			return named.length > 1 || short("r") || long("-revert");
		case "tree": // -o FILE writes it; -R writes a file in every folder
			return short("oR");
		case "file": // -C compiles a magic file
			return short("C") || long("--compile");
		case "date": // -s, or a time given as digits (0101000030), sets the clock; -f reads a file and prints its lines back in its errors
			return short("sf") || long("--set", "--file") || unlessValueOf(/^(-[a-zA-Z]*[drv]|--date|--reference)$/).some(arg => /^\d{4,12}(\.\d{2})?$/.test(arg));
		case "hostname": // a name, or a file, sets it: only the read-only options
			return args.some(arg => !/^-(s|f|d|i|I|a|A|-short|-fqdn|-long|-domain|-ip-address|-all-ip-addresses|-alias)$/.test(arg));
		case "jq": // its env builtin prints the environment, where tokens often are
			return args.some(arg => /\benv\b|\$ENV/.test(arg));
		default:
			return false;
	}
}

/**
 * The message that carries the user's note on a command (or other tool call) they rejected, and the
 * command as they changed it, if they did. omp's answer to a permission can only say "rejected", so
 * this goes to omp as the user's next message (see Controller.#requestPermission).
 */
export function rejectedCommandMessage(rejected: { command?: string; title?: string }, note: string, changed?: string): string {
	// A fence longer than any run of backticks in the commands, so one holding ``` can't close it early.
	const longest = Math.max(0, ...[rejected.command ?? "", changed ?? ""].flatMap(text => text.match(/`+/g) ?? []).map(run => run.length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	const lines: string[] = [];
	if (rejected.command !== undefined) lines.push("I rejected this command, so it did not run:", fence, rejected.command, fence);
	else lines.push(`I rejected this tool call, so it did not run: ${rejected.title ?? "(no title)"}`);
	if (changed) lines.push("Run this instead:", fence, changed, fence);
	if (note) lines.push(`My note: ${note}`);
	lines.push("Do what I ask here instead of what I rejected, then continue with the task.");
	return lines.join("\n");
}

/** Parse omp's generic approval prompt ("Allow tool: edit\nFile: x"). */
export function parseApprovalMessage(message: string): { toolName: string; details: string } | undefined {
	const match = /^Allow tool:\s*(\S+)\s*\n?([\s\S]*)$/.exec(message.trim());
	if (!match) return undefined;
	return { toolName: match[1], details: match[2].trim() };
}

/** The code an eval tool call runs (one `code` string, or `cells` each with code), or undefined. */
export function codeOfToolInput(rawInput: unknown): string | undefined {
	if (typeof rawInput !== "object" || rawInput === null) return undefined;
	const input = rawInput as { code?: unknown; cells?: unknown };
	if (typeof input.code === "string") return input.code;
	if (!Array.isArray(input.cells)) return undefined;
	const codes: string[] = [];
	for (const cell of input.cells) {
		if (typeof cell?.code === "string") codes.push(cell.code);
	}
	if (codes.length === 0) return undefined;
	return codes.join("\n\n");
}

/**
 * The distinct web addresses written out in full in a piece of code, in order, and whether any
 * other address is built from a variable (its real value is not in the code, so it is left out).
 */
export function urlsIn(text: string): { urls: string[]; someHidden: boolean } {
	const urls: string[] = [];
	let someHidden = false;
	for (const match of text.matchAll(/https?:\/\/[^\s"'`<>()[\]{}]*/g)) {
		const after = text.slice(match.index + match[0].length);
		let built = false;
		if (match[0].endsWith("//")) built = true; // "https://" + host
		if (after.startsWith("{")) built = true; // `https://${host}`, f"https://{host}", "https://{}".format(host)
		if (match[0].includes("%s") || match[0].endsWith("%")) built = true; // "https://%s" % host, "%(name)s"
		if (/^["'`]\s*\+/.test(after)) built = true; // "https://example.com/" + path
		if (built) someHidden = true;
		else urls.push(match[0].replace(/[.,;:]+$/, ""));
	}
	return { urls: [...new Set(urls)], someHidden };
}

/** Tools whose output always passes through our diff review before it is saved. */
export const DIFF_REVIEWED_TOOLS = new Set(["edit", "write"]);

/** Message returned to the agent (as a failed write) when the file changed while its review was open. */
export function staleFileMessage(displayPath: string): string {
	return [
		`${displayPath} changed while this change was waiting for review (edited by the user or by another session).`,
		"Nothing was saved. Read the file again and redo the change on its current content.",
	].join(" ");
}

/** What the user wrote when rejecting: per hunk (by index) and for the whole file. */
export interface ReviewNotes {
	hunks: (string | undefined)[];
	file?: string;
}

/** Message returned to the agent (as a failed write) when the user rejected some or all hunks. */
export function rejectionMessage(
	displayPath: string,
	hunks: Hunk[],
	accepted: readonly boolean[],
	notes: ReviewNotes = { hunks: [] },
): string {
	const rejected = hunks.filter((_, i) => !accepted[i]);
	const acceptedCount = hunks.length - rejected.length;
	const noteOn = (hunk: Hunk) => notes.hunks[hunk.index];
	const lines: string[] = [];
	if (acceptedCount === 0) {
		lines.push(`The user rejected this change to ${displayPath}. The file was NOT modified.`);
	} else {
		lines.push(
			`The user reviewed this change to ${displayPath} and accepted ${acceptedCount} of ${hunks.length} hunks.`,
			"The accepted hunks ARE saved in the file. The rejected hunks below were NOT applied:",
		);
	}
	if (acceptedCount > 0 || hunks.length > 1) {
		for (const hunk of rejected) {
			lines.push("", describeHunk(hunk));
			if (noteOn(hunk)) lines.push(`The user's note on this change: ${noteOn(hunk)}`);
		}
	} else if (noteOn(rejected[0])) {
		lines.push("", `The user's note on this change: ${noteOn(rejected[0])}`);
	}
	if (notes.file) lines.push("", `The user's note on this file: ${notes.file}`);

	if (notes.file || rejected.some(noteOn)) {
		lines.push(
			"",
			"Do what the user's notes ask: they say what to do instead of the rejected changes. Do not re-apply the rejected changes as they were.",
		);
	} else {
		lines.push(
			"",
			"The user does not want the rejected changes and gave no further explanation. Do not ask why and do not re-apply them or try an alternative to them.",
		);
	}
	lines.push("Continue with the rest of the task. Read the file again before editing it further.");
	return lines.join("\n");
}
