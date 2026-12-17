/**
 * The rules every approval mode keeps (see Controller.#requestPermission): commands that always ask,
 * even in Auto mode, where everything else runs without asking; the dangerous ones say so on their card.
 * They read the command's text, so a command hidden from them (a variable, a script fetched and run)
 * is caught by the rules for running other programs instead (`eval`, `sh -c`, `| sh`, `xargs`).
 */
import { isAbsolute, resolve } from "node:path";
import { MAYBE_SENSITIVE, SENSITIVE_FILE, SENSITIVE_FOLDER } from "./policy";

export type RuleDecision = { decision: "allow" } | { decision: "ask"; reason: string; dangerous?: boolean };

/** A path or a backslash a program name may be written with (/bin/rm, ./rm, \rm): still that program. */
const PATH = String.raw`(?:\\|[^\s;&|()<>\x60'"]*\/)?`;
/** Where a command starts its words: the start, a separator, a pipe, a subshell or command substitution, or a space. */
const AT = String.raw`(?:^|[\s;&|(\x60])${PATH}`;
/** Where a command starts: the start, after a separator, a pipe, a subshell or command substitution. */
const START = String.raw`(?:^|[;&|(\x60\n])\s*${PATH}`;
/** The rest of the same simple command (up to ; & | or a new line). */
const SAME = String.raw`[^;&|\n]*`;

interface Rule {
	pattern: RegExp;
	reason: string;
	/** Matched against the command as typed, quotes and here-documents included (SQL is quoted). */
	raw?: boolean;
}

/** Commands that can't be undone and are rarely meant: they ask in every mode, marked as dangerous. */
const DANGEROUS: Rule[] = [
	{ pattern: new RegExp(String.raw`${AT}git\b${SAME}\bpush\b${SAME}\s(--force\b|--force-with-lease\b|-[a-zA-Z]*f\b|\+\S)`), reason: "a forced git push" },
	{
		pattern: new RegExp(String.raw`${AT}rm\s+(-\S+\s+)*-[a-zA-Z]*[rR]${SAME}\s((~|\$HOME|\$\{HOME\})(/\*?)?|/\*?)(?=[\s;&|]|$)`),
		reason: "deleting your home folder or the whole disk",
	},
	{ pattern: new RegExp(String.raw`${AT}kubectl\b${SAME}\bdelete\s+(namespaces?|ns)\b`), reason: "deleting a Kubernetes namespace" },
];

const ASK: Rule[] = [
	// `install` only as a command of its own: "npm install" is the installs rule below.
	{ pattern: new RegExp(String.raw`${AT}(rm|rmdir|unlink|shred|mv|cp|ln|truncate|dd|chmod|chown|chgrp|mkdir|touch|rsync)\b|${START}install\s`), reason: "deletes, moves, copies or changes files" },
	// Also 2>err.log and &>out.log; not 2>&1 (to another stream) or > /dev/null.
	// And >&file (stdout and stderr to a file); not >&2 or >&-.
	{ pattern: /(^|[^<>=-])(\d*|&)>>?\|?\s*(?!&\d|&-|\/dev\/null\b)[^\s&|;>]|(^|[^<>=-])\d*>&\s*(?![\d-]|\/dev\/null\b)[^\s;&|<>]/, reason: "writes a file (>)" },
	{ pattern: new RegExp(String.raw`${AT}tee\b`), reason: "writes a file (tee)" },
	{ pattern: new RegExp(String.raw`${AT}(sed|perl)\b${SAME}\s(-[a-zA-Z]*i|--in-place)\b`), reason: "changes a file in place" },
	{ pattern: new RegExp(String.raw`${AT}(patch|unzip|gunzip|bunzip2)\b|${AT}tar\b${SAME}(\s-?[a-zA-Z]*x|--extract)`), reason: "unpacks or patches files" },
	{ pattern: new RegExp(String.raw`${AT}curl\b${SAME}\s(-[a-zA-Z]*[oO]\b|--output\b|--remote-name)|${AT}wget\b(?!${SAME}\s(-q?O\s*-|--output-document=-))`), reason: "downloads to a file" },
	{
		// Not git fetch: it only updates what is known of the remote. git config only reading a value
		// (one name, or --get/--list) and git branch only listing don't ask either.
		pattern: new RegExp(
			String.raw`${AT}git\b${SAME}\b(commit|push|pull|reset|checkout|switch|restore|merge|rebase|stash|clean|tag|am|apply|cherry-pick|revert|rm|mv|init|clone|worktree|submodule|gc|prune|update-ref|symbolic-ref|notes|replace|filter-branch|filter-repo)\b` +
				String.raw`|${AT}git\b${SAME}\blfs\s+(push|pull|fetch|install|uninstall|migrate|track|untrack|checkout|prune)\b` +
				String.raw`|${AT}git\b${SAME}\bbranch\s+(-[a-zA-Z]*[dDmMcCfu]\b|--(delete|move|copy|force|set-upstream-to|unset-upstream|edit-description)\b|(-\S+\s+)*[^\s;&|-])` +
				String.raw`|${AT}git\b${SAME}\bconfig\s+((-\S+\s+)*)(--(add|unset|unset-all|replace-all|rename-section|remove-section|edit)\b|-e\b|[^\s;&|-]\S*\s+[^\s;&|])` +
				// Settings given on the command line, and the programs fetch and push may be told to run.
				String.raw`|${AT}git\b${SAME}\s(-c\s|--config-env\b|--upload-pack\b|--receive-pack\b|--exec\b)`,
		),
		reason: "a git command that changes the repository",
	},
	{
		pattern: new RegExp(String.raw`${AT}kubectl\b${SAME}\b(apply|delete|patch|edit|scale|rollout|replace|create|set|label|annotate|drain|cordon|uncordon|taint|exec|cp|run|expose|autoscale)\b`),
		reason: "changes the Kubernetes cluster",
	},
	{ pattern: new RegExp(String.raw`${AT}helm\b${SAME}\b(install|upgrade|uninstall|delete|rollback)\b`), reason: "changes a Helm release" },
	{
		pattern: new RegExp(String.raw`${AT}docker\b${SAME}\b(rm|rmi|stop|kill|restart|run|exec|cp|push|prune|create|update|pause|down|up|build)\b`),
		reason: "changes containers or images",
	},
	{ pattern: new RegExp(String.raw`${AT}flux\b${SAME}\b(reconcile|suspend|resume|delete|create)\b`), reason: "changes the cluster (flux)" },
	{
		pattern: new RegExp(String.raw`${AT}((npm|pnpm|yarn|bun)\s+(i|install|add|remove|rm|uninstall|update|upgrade|ci|link|publish)|pip3?\s+(install|uninstall)|uv\s+(add|remove|sync|pip\s+(install|uninstall))|brew\s+(install|uninstall|upgrade|update|link)|apt(-get)?\s|cargo\s+install|gem\s+install|go\s+install)\b`),
		reason: "installs or removes software",
	},
	{ pattern: new RegExp(String.raw`${AT}(sudo|su|doas)\b`), reason: "runs as administrator" },
	{
		// Also after a launcher (timeout 60 bash -c …, nohup sh -c …, env eval …): any word before them.
		pattern: new RegExp(String.raw`${AT}(eval|exec|xargs|source|watch|script|tmux|screen)\s|${START}\.\s|${AT}(bash|sh|zsh|fish|dash|ksh)\s+(-\S+\s+)*-[a-zA-Z]*c\b|\|\s*(bash|sh|zsh|fish)\b|\|\s*(python3?|node)\s*($|[;&|)])`),
		reason: "runs a command the rules can't read",
	},
	{ pattern: new RegExp(String.raw`${AT}find\b${SAME}\s-(exec|execdir|ok|okdir|delete)\b`), reason: "find that runs or deletes" },
	// Its command runs on another machine, out of the rules' sight (and quoted, so not read here either).
	{ pattern: new RegExp(String.raw`${AT}(ssh|mosh)\s`), reason: "runs commands on another machine" },
	// Code fed to an interpreter on its input: piped in (curl … | python3 -), or from a file (python3 < x.py).
	{
		pattern: new RegExp(String.raw`\|\s*(python3?(\.\d+)?|node|ruby|perl|php)((\s+-[a-zA-Z]*)*)(\s+-)?\s*($|[;&|)])|${AT}(python3?(\.\d+)?|node|ruby|perl|php|bash|sh|zsh|fish)\b${SAME}\s<\s*[^<\s]`),
		reason: "feeds code to an interpreter that the rules can't check",
	},
	// Writes hidden in a quoted one-liner: awk printing to a file or running a command, sed's w and e commands.
	{
		// awk: system(), print > file, print | "cmd", "cmd" | getline; a comparison (NR > 1) is fine.
		pattern: new RegExp(
			String.raw`${AT}[gmn]?awk\b[^;&|\n]*('[^']*(system\s*\(|\bprintf?\b[^;}']*>|\|\s*"|"\s*\|\s*getline)[^']*'|"(?:[^"\\]|\\.)*(system\s*\(|\bprintf?\b[^;}"]*>)(?:[^"\\]|\\.)*")` +
				String.raw`|${AT}sed\b[^;&|\n]*(['"])[^'"]*(\/[gpIiM0-9]*[we](?=\s|\4)|(^|[;{\s'"])[wWe]\s+\S)[^'"]*\4`,
		),
		reason: "writes files or runs commands from awk or sed",
		raw: true,
	},
	{ pattern: new RegExp(String.raw`${AT}(perl|ruby|php)\b${SAME}\s-[a-zA-Z]*[eErR]\b`), reason: "runs Perl, Ruby or PHP code the rules can't check" },
	{
		pattern: new RegExp(String.raw`${AT}(curl|wget|http|https)\b${SAME}(\s-X\s*(POST|PUT|PATCH|DELETE)\b|\s--request\s+(POST|PUT|PATCH|DELETE)\b|\s(-d|--data\S*|-F|--form|-T|--upload-file|--json)\b|\s--post-(data|file)\b)`, "i"),
		reason: "sends data to a server (POST, PUT, DELETE…)",
	},
	{
		pattern: new RegExp(String.raw`${AT}(psql|mysql|sqlite3|mongosh|redis-cli|clickhouse-client)\b[^;&|]*\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|flushall|flushdb)\b`, "i"),
		reason: "changes a database",
		raw: true,
	},
];

/**
 * The command as the shell rules read it: comments and here-document bodies left out, and quoted text
 * too, except a quoted single word (`"rm"`, `"--force"`, `"$HOME"`), which is read without its quotes,
 * and what a double-quoted string runs (`"$(rm x)"`), which is read as a command.
 */
function shellText(command: string): string {
	return command
		.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, "<<$2$3")
		.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, quoted => {
			const inner = quoted.slice(1, -1);
			// Not one holding a #: without its quotes it would read as a comment, hiding the rest of the line.
			if (/^[^\s<>|;&()\x60#]+$/.test(inner)) return inner;
			const runs = quoted.startsWith('"') ? inner.match(/\$\([^)]*\)|\x60[^\x60]*\x60/g) : null;
			return runs ? `'' ${runs.map(run => `; ${run.replace(/^\$\(|\)$|\x60/g, " ")} ;`).join(" ")}` : "''";
		})
		.replace(/(^|\s)#[^\n]*/g, "$1");
}

/** Inline Python, or a script it runs: what in it writes, deletes or runs something. */
const PYTHON_WRITES: { pattern: RegExp; what: string }[] = [
	{ pattern: /\bopen\s*\([^)]*,\s*(mode\s*=\s*)?[rbt]?['"][^'"]*[wax+]/, what: "opens a file for writing" },
	{ pattern: /\.(write_text|write_bytes|touch|mkdir|unlink|rmdir|rename|symlink_to|hardlink_to|chmod)\s*\(/, what: "writes or deletes a file" },
	{ pattern: /(?<!sys\.std(out|err))\.write(lines)?\s*\(/, what: "writes to a file" },
	{ pattern: /\bos\.(remove|unlink|rmdir|removedirs|rename|replace|renames|makedirs|mkdir|chmod|chown|truncate|link|symlink|system|popen|exec\w*|spawn\w*|kill)\b/, what: "changes files or runs a command (os)" },
	{ pattern: /\bshutil\.|\bfrom\s+shutil\s+import\b/, what: "copies, moves or deletes files (shutil)" },
	{
		pattern: /\bfrom\s+os\s+import\b[^\n]*\b(remove|unlink|rmdir|removedirs|rename|replace|renames|makedirs|mkdir|chmod|chown|truncate|link|symlink|system|popen|exec\w*|spawn\w*|kill)\b|\bfrom\s+os\s+import\s+\*/,
		what: "changes files or runs a command (os)",
	},
	{ pattern: /\b__import__\s*\(|\bimportlib\b|(?<![\w.])(exec|eval)\s*\(|\bgetattr\s*\(\s*(os|shutil|subprocess|pathlib)\b/, what: "runs code built at run time (exec, eval, __import__)" },
	{ pattern: /\bimport\s+(os|shutil|subprocess|pty)\s+as\b|\bfrom\s+(os|shutil|subprocess)\s+import\b[^\n]*\bas\b/, what: "imports os, shutil or subprocess under another name" },
	{ pattern: /\bsubprocess\b|\bpty\.spawn\b|\bfrom\s+pty\s+import\b/, what: "runs a command (subprocess)" },
	{ pattern: /\.to_(csv|json|parquet|excel|pickle|feather|hdf|sql|html|markdown|latex|stata|orc|xml)\s*\(/, what: "saves a table to a file" },
	{ pattern: /\b(json|pickle|yaml|toml|marshal)\.(safe_)?dump\s*\(|\bnp\.(save\w*|tofile)\b|\.savefig\s*\(|\.save\s*\(/, what: "saves data to a file" },
	{ pattern: /\bsqlite3\b|\.execute(many)?\s*\(\s*['"]\s*(insert|update|delete|drop|alter|create)/i, what: "changes a database" },
	{ pattern: /\b(requests|httpx|session)\.(post|put|patch|delete)\s*\(|\burlopen\s*\([^)]*data\s*=/i, what: "sends data to a server" },
	{ pattern: /\b(tempfile|zipfile|tarfile)\.\w+\([^)]*['"][wax]/, what: "writes an archive or temporary file" },
	// omp's eval tool also runs JavaScript.
	{
		pattern:
			/(\bfs|\brequire\s*\(\s*['"](node:)?fs(\/promises)?['"]\s*\))\.(promises\.)?(write|append|rm|unlink|rename|mkdir|copy|cp|truncate|chmod|chown|symlink|link)\w*\s*\(|\bchild_process\b|\bBun\.(write|spawn|\$)|\bBun\.file\([^)]*\)\.(delete|write)\b|\{[^}]*\b(write|append|rm|unlink|rename|mkdir|copy|cp|truncate|chmod|chown|symlink|link)\w*\b[^}]*\}\s*(=\s*(await\s+)?(require|import)\s*\(|from\s*['"](node:)?fs)|\b(?!fs\b)\w+\s*=\s*require\s*\(\s*['"](node:)?fs|import\s*\*\s*as\s+(?!fs\b)\w+\s+from\s*['"](node:)?fs/,
		what: "writes files or runs a command",
	},
];

/** What in this Python code writes, deletes or runs something, if anything. */
export function pythonWrites(code: string): string | undefined {
	return PYTHON_WRITES.find(({ pattern }) => pattern.test(code))?.what;
}

/** Inline Python in a command: `python -c "…"`, or a here-document fed to it (`python3 - <<'EOF' … EOF`). */
export function inlinePython(command: string): string[] {
	const codes: string[] = [];
	for (const match of command.matchAll(/\bpython3?(\.\d+)?\s+(?:-[a-zA-Z]+\s+)*-c\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/g)) codes.push(match[2] ?? match[3] ?? "");
	for (const match of command.matchAll(/\bpython3?(?:\.\d+)?\b[^\n<]*<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\s*(?:\n|$)/g)) codes.push(match[2]);
	return codes;
}

/** Shell code fed to a shell in a here-document (`bash <<'EOF' … EOF`). */
function shellHereDocs(command: string): string[] {
	return [...command.matchAll(/(?:^|[\s;&|(])(?:\\|[^\s;&|()<>\x60'"]*\/)?(?:bash|sh|zsh|fish|dash|ksh)\b[^\n<]*<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\s*(?:\n|$)/g)].map(match => match[2]);
}

/** JavaScript run inline: `node -e "…"`, `node -p '…'`, or a here-document fed to node. */
function inlineNode(command: string): string[] {
	const codes: string[] = [];
	for (const match of command.matchAll(/\bnode\s+(?:-[a-zA-Z-]+\s+)*-[ep]\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/g)) codes.push(match[1] ?? match[2] ?? "");
	for (const match of command.matchAll(/\bnode\b[^\n<]*<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\s*(?:\n|$)/g)) codes.push(match[2]);
	return codes;
}

/** Inline code passed in double quotes with a $ in it: built from a variable, so not what the rules read. */
function codeFromVariable(command: string): boolean {
	return /\b(python3?(\.\d+)?\s+(-[a-zA-Z]+\s+)*-c|node\s+(-[a-zA-Z-]+\s+)*-[ep])\s+"(?:[^"\\]|\\.)*\$/.test(command);
}

/** The script files a command runs with Python, or as a shell script (`bash x.sh`, `./x.sh`). */
function scriptsRun(command: string): { path: string; python: boolean; awk?: boolean }[] {
	const scripts: { path: string; python: boolean; awk?: boolean }[] = [];
	for (const match of command.matchAll(/(?:^|[\s;&|(])python3?(?:\.\d+)?\s+((?:-[a-zA-Z]+\s+)*)([^\s;&|<>'"-][^\s;&|<>]*)/g)) {
		if (/(^|\s)-[a-zA-Z]*[cm]\s*$/.test(match[1])) continue; // -c code or -m module: not a file
		scripts.push({ path: match[2], python: true });
	}
	// A shell given a file (bash x.bash, sh -x run), and a program run by its path at a command's start (./deploy).
	for (const match of command.matchAll(/(?:^|[\s;&|(])(?:bash|sh|zsh|dash|ksh)\s+((?:-[a-zA-Z]+\s+)*)([^\s;&|<>'"-][^\s;&|<>]*)/g)) {
		if (/(^|\s)-[a-zA-Z]*[cs]\s*$/.test(match[1])) continue; // -c code (a rule of its own) or -s (its input)
		scripts.push({ path: match[2], python: false });
	}
	for (const match of command.matchAll(/(?:^|[;&|(\n])\s*(\.{1,2}\/[^\s;&|<>]+)/g)) scripts.push({ path: match[1], python: /\.py$/.test(match[1]) });
	for (const match of command.matchAll(/(?:^|[\s;&|(])[gmn]?awk\b[^;&|\n]*\s-f\s*([^\s;&|<>]+)/g)) scripts.push({ path: match[1], python: false, awk: true });
	return scripts;
}

/** What in a shell script a rule would ask about, or inline Python in it that writes, if anything. */
function shellScriptWrites(text: string): string | undefined {
	const ruled = matchRules(text);
	if (ruled.decision !== "allow") return ruled.dangerous ? `includes ${ruled.reason}` : ruled.reason;
	for (const code of inlinePython(text)) {
		const writes = pythonWrites(code);
		if (writes) return `runs Python that ${writes}`;
	}
	return undefined;
}

/** A command runs a Python module (`python -m pytest`): its code can't be read here. */
function runsModule(command: string): boolean {
	return /(?:^|[\s;&|(])python3?(?:\.\d+)?\s+(?:-[a-zA-Z]+\s+)*-m\s+(?!json\.tool\b)\S/.test(command);
}

/** The first rule a command matches, the dangerous ones first. */
function matchRules(command: string): RuleDecision {
	const shell = shellText(command);
	const hit = (rule: Rule) => rule.pattern.test(rule.raw ? command : shell);
	const dangerous = DANGEROUS.find(hit);
	if (dangerous) return { decision: "ask", reason: dangerous.reason, dangerous: true };
	const asked = ASK.find(hit);
	if (asked) return { decision: "ask", reason: asked.reason };
	return { decision: "allow" };
}

/** Words the shell reads before a command in a list or block: the program is the word after them. */
const SHELL_KEYWORDS = new Set(["{", "!", "if", "then", "else", "elif", "do", "while", "until", "time"]);

/** Words that run the command after them: their own options and arguments, then the program. */
const LAUNCHERS = new Set(["timeout", "nohup", "env", "nice", "ionice", "stdbuf", "time", "command", "exec", "setsid", "sudo", "doas", "caffeinate", "unbuffer", "chronic", "xargs", "builtin"]);

/**
 * Why the rules can't read a command plainly, if they can't: Auto then asks rather than guess. The shell
 * has many ways to spell one command (r''m, r\m, $'\x72m', a program in a variable, quotes inside a
 * word): the rules read words as typed, so anything that may spell a program another way asks.
 */
/**
 * A here-document marker (<<EOF) inside quotes or a comment. The rules take one for a here-document and
 * leave out the lines after it up to its end word, lines that the shell runs: so it asks.
 */
function hereDocMarkerHidden(command: string): boolean {
	let quote: "'" | '"' | undefined;
	let comment = false;
	for (let i = 0; i < command.length; i++) {
		const c = command[i];
		// Only what reads as a marker (<<EOF, <<'EOF'): a bare "<<" in a search pattern is fine.
		const marker = () => /^<<-?\s*['"]?\w/.test(command.slice(i));
		if (comment) {
			if (c === "\n") comment = false;
			else if (marker()) return true;
			continue;
		}
		if (quote) {
			if (c === "\\" && quote === '"') i++;
			else if (c === quote) quote = undefined;
			else if (marker()) return true;
			continue;
		}
		if (c === "\\") {
			i++;
			continue;
		}
		if (c === "'" || c === '"') quote = c;
		else if (c === "#" && (i === 0 || /\s/.test(command[i - 1]))) comment = true;
		else if (command.startsWith("<<", i)) {
			// A real one: its body (which may hold quotes of any kind) is skipped up to its end word.
			const marker = /^<<-?\s*(['"]?)(\w+)\1/.exec(command.slice(i));
			if (!marker) continue;
			const lineEnd = command.indexOf("\n", i);
			if (lineEnd === -1) return false;
			const end = new RegExp(String.raw`\n\s*${marker[2]}\s*(?=\n|$)`).exec(command.slice(lineEnd));
			if (!end) return false;
			// The rest of the marker's line is still shell; scan it, then jump past the body.
			const rest = command.slice(i + marker[0].length, lineEnd);
			if (hereDocMarkerHidden(rest)) return true;
			i = lineEnd + end.index + end[0].length - 1;
		}
	}
	return false;
}

export function unreadableShell(command: string): string | undefined {
	if (hereDocMarkerHidden(command)) return "a here-document marker (<<) sits inside quotes or a comment";
	// With its end word unquoted (<<EOF, not <<'EOF'), a here-document runs the $(…) and backticks in it.
	for (const match of command.matchAll(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n([\s\S]*?)\n\s*\2\s*(?=\n|$)/g)) {
		if (match[1] === "" && /\$\(|\x60/.test(match[3])) return "its here-document runs commands ($(…) or backticks)";
	}
	const text = command.replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2\s*(?=\n|$)/g, "<<$2$3");
	let quote: "'" | '"' | undefined;
	let word = "";
	let words: string[] = [];
	const segments: string[][] = [];
	const endWord = () => {
		if (word) words.push(word);
		word = "";
	};
	const endSegment = () => {
		endWord();
		if (words.length) segments.push(words);
		words = [];
	};
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === "\x60" && quote !== "'") return "it runs a command in backticks";
		if (quote) {
			if (c === quote) quote = undefined;
			else if (quote === '"' && c === "\\") word += text[++i] ?? "";
			word += c === quote ? c : quote === '"' && text[i - 1] === "\\" ? "" : c;
			continue;
		}
		if (c === "#" && !word) {
			const end = text.indexOf("\n", i);
			i = (end === -1 ? text.length : end) - 1;
			continue;
		}
		if (c === "$" && (text[i + 1] === "'" || text[i + 1] === '"')) return "it uses $'…' quoting";
		if (c === "\\") {
			const next = text[i + 1] ?? "";
			if (next === "\n" || next === "\r") {
				i++; // a line continuation
				continue;
			}
			if (/[\w'"$\\]/.test(next)) return "it escapes characters with \\";
			word += c + next;
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			word += c;
			continue;
		}
		if (/[;&|()\n\x60]/.test(c)) {
			endSegment();
			continue;
		}
		if (c === " " || c === "\t") {
			endWord();
			continue;
		}
		word += c;
	}
	if (quote) return "it has a quote that isn't closed";
	endSegment();
	for (const segment of segments) {
		let i = 0;
		// Settings before the program (FOO=1 cmd), and launchers with their options and arguments.
		while (i < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[i])) i++;
		while (i < segment.length && LAUNCHERS.has(segment[i])) {
			i++;
			while (i < segment.length && (/^-/.test(segment[i]) || /^\d+[smhd]?$/.test(segment[i]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[i]))) i++;
		}
		// After {, ! and the shell's keywords (then, do…), the next word is the program.
		while (i < segment.length && SHELL_KEYWORDS.has(segment[i])) i++;
		const program = segment[i];
		if (program === undefined || /^[<>]/.test(program) || program === "}") continue;
		if (program.includes("$")) return "its program is chosen by a variable";
		// A plain name or path, or one quoted whole ("rm"): anything else may spell a program another way.
		if (!/^(\\?[\w./~+:@%,-]+|"[\w./~+:@%,-]+"|'[\w./~+:@%,-]+'|\[\[?)$/.test(program)) return "its program name is written in a way the rules can't read";
	}
	return undefined;
}

/** Text naming a secret: a key, token or password file or folder, or a pattern that may match one. */
export function namesSecret(text: string): boolean {
	return text.split(/[\s;&|<>()'"=`,]+/).some(typed => {
		if (typed === "") return false;
		// omp's read takes a line range after the name (.env:1-20); a path may come as a file:// address.
		const word = typed.replace(/^file:\/\//, "").replace(/:[^/:]*$/, "");
		return [typed, word].some(form => SENSITIVE_FOLDER.test(form) || SENSITIVE_FILE.test(form) || (/[*?[{]/.test(form) && MAYBE_SENSITIVE.test(form)));
	});
}

/** What makes a command dangerous (it asks in every mode, marked so), if anything does. */
export function dangerOf(command: string): string | undefined {
	const ruled = matchRules(command);
	return ruled.decision === "ask" && ruled.dangerous ? ruled.reason : undefined;
}

/**
 * In Auto mode, whether a command runs without asking: not if a rule asks about it, if it names a
 * secret, if inline Python or a script it runs writes, deletes or runs something, or if a script it
 * runs can't be read. `readScript` gives a script's text (undefined when it can't be read).
 */
export function autoDecision(command: string, folder: string, readScript: (path: string) => string | undefined): RuleDecision {
	const ruled = matchRules(command);
	if (ruled.decision !== "allow") return ruled;
	const unreadable = unreadableShell(command);
	if (unreadable) return { decision: "ask", reason: `the rules can't read it plainly (${unreadable})` };
	if (namesSecret(command)) return { decision: "ask", reason: "reads a secret (a key, token or password file)" };
	if (codeFromVariable(command)) return { decision: "ask", reason: "runs code built from a variable, which can't be checked here" };
	for (const code of inlinePython(command)) {
		const writes = pythonWrites(code);
		if (writes) return { decision: "ask", reason: `Python that ${writes}` };
	}
	for (const code of inlineNode(command)) {
		const writes = pythonWrites(code);
		if (writes) return { decision: "ask", reason: `JavaScript that ${writes}` };
	}
	for (const body of shellHereDocs(command)) {
		const writes = shellScriptWrites(body);
		if (writes) return { decision: "ask", reason: `shell code fed to a shell that ${writes}` };
	}
	if (/(?:^|[\s;&|(])(ruby|perl|php)\b[^\n<]*<</.test(command)) return { decision: "ask", reason: "feeds code to an interpreter that the rules can't check" };
	if (runsModule(command)) return { decision: "ask", reason: "runs a Python module, whose code can't be checked here" };
	for (const script of scriptsRun(command)) {
		const path = isAbsolute(script.path) ? script.path : resolve(folder, script.path.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
		const text = readScript(path);
		if (text === undefined) return { decision: "ask", reason: `runs ${script.path}, which can't be read to check it` };
		const writes = script.awk
			? /system\s*\(|\bprintf?\b[^;}]*>|\|\s*"|"\s*\|\s*getline/.test(text)
				? "writes files or runs commands (awk)"
				: undefined
			: script.python || /^#!.*python/.test(text)
				? pythonWrites(text)
				: shellScriptWrites(text);
		if (writes) return { decision: "ask", reason: `runs ${script.path}, which ${writes}` };
	}
	return { decision: "allow" };
}
