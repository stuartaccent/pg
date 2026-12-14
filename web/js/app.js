// The SQL editors, query tabs and tree actions. Bundled into web/static/app.js
// by `npm run build`.
import { basicSetup, EditorView } from "codemirror";
import { PostgreSQL, sql } from "@codemirror/lang-sql";
import { HighlightStyle, LanguageSupport, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { Compartment, Prec } from "@codemirror/state";
import { keymap, placeholder } from "@codemirror/view";
import { parseMixed } from "@lezer/common";
import { tags } from "@lezer/highlight";
import { formatDialect, postgresql } from "sql-formatter";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import {
	Activity, AlignLeft, Archive, Bookmark, Box, Check, ChevronDown, Columns3, Copy, CopyX, Database, Download, Eye, FileCode, FileInput,
	FilePen, Folder, FolderOpen, Gauge, Hash, HeartPulse, History, KeyRound, Languages, Layers, ListTree, Lock, LockOpen, Play, Plus, Puzzle, RefreshCw, Replace, Save,
	Search, Server, Settings, Shapes, ShieldCheck, Sigma, Square, SquareFunction, SquareTerminal, Star, SunMoon, Table2, Trash2, User, Users, X, Zap, createIcons,
} from "lucide";
import { fillParams, paramNames } from "./params.mjs";
import { warningFor } from "./risky.mjs";
import { tablesAt } from "./tables.mjs";
import { updateSQL } from "./update.mjs";

// Shortcut hints say ⌘ on a Mac and Ctrl elsewhere, as CodeMirror's Mod does.
const isMac = /Mac/.test(navigator.platform);
const views = new Map(); // tab id to its editor
const language = new Compartment();
let completions = {};
let activeTab;
const MIN_PANE = 80; // the smallest a dragged pane gets; what's beside it keeps twice this, as it holds the buttons too

// The icons the page uses, bundled so they work offline. The markup asks for
// one with <i data-lucide="name">; createIcons swaps it for the SVG.
const icons = {
	Activity, AlignLeft, Archive, Bookmark, Box, Check, ChevronDown, Columns3, Copy, CopyX, Database, Download, Eye, FileCode, FileInput,
	FilePen, Folder, FolderOpen, Gauge, Hash, HeartPulse, History, KeyRound, Languages, Layers, ListTree, Lock, LockOpen, Play, Plus, Puzzle, RefreshCw, Replace, Save,
	Search, Server, Settings, Shapes, ShieldCheck, Sigma, Square, SquareFunction, SquareTerminal, Star, SunMoon, Table2, Trash2, User, Users, X, Zap,
};
// Only within root: the SVGs keep data-lucide, so drawing the whole page
// again redraws every icon there, which made each tree expand slower.
// An icon loaded on its own is drawn from its parent, as root's own match isn't searched.
const drawIcons = (root) =>
	createIcons({ icons, root: root.matches?.("[data-lucide]") ? root.parentElement : root, attrs: { "aria-hidden": "true" } });

// Parses a dollar-quoted string's body as SQL too, so function bodies and do
// blocks are highlighted rather than shown as one string.
const postgres = PostgreSQL.language.configure({
	wrap: parseMixed((node, input) => {
		if (node.name !== "String" || input.read(node.from, node.from + 1) !== "$") return null;
		const text = input.read(node.from, node.to);
		const tag = text.slice(0, text.indexOf("$", 1) + 1);
		const closed = text.length >= 2 * tag.length && text.endsWith(tag);
		return { parser: postgres.parser, overlay: [{ from: node.from + tag.length, to: closed ? node.to - tag.length : node.to }] };
	}),
});

const sqlLanguage = () => {
	const support = sql({ dialect: PostgreSQL, schema: completions.schemas ?? {}, defaultSchema: completions.defaultSchema || undefined });
	return new LanguageSupport(postgres, support.support);
};

// Which names need quotes is the server's call, as reserved words do too.
const quoteIfNeeded = (name) => (completions.quote?.has(name) ? `"${name.replaceAll('"', '""')}"` : name);

// Offers the columns of the tables in the statement under the cursor. lang-sql
// only completes them after a table name or alias and a dot.
function columnCompletions(context) {
	const word = context.matchBefore(/[\w$]*/);
	if (!word || (word.from === word.to && !context.explicit)) return null;
	if (context.state.sliceDoc(word.from - 1, word.from) === ".") return null;
	if (/String|Comment/.test(syntaxTree(context.state).resolveInner(context.pos, -1).name)) return null;

	const seen = new Set();
	const options = [];
	for (const { schema, table } of tablesAt(context.state.doc.toString(), context.pos)) {
		for (const column of completions.schemas?.[schema ?? completions.defaultSchema]?.[table] ?? []) {
			if (seen.has(column)) continue;
			seen.add(column);
			options.push({ label: column, apply: quoteIfNeeded(column), detail: table, type: "property", boost: 99 });
		}
	}
	return options.length ? { from: word.from, options, validFor: /^[\w$]*$/ } : null;
}

// Colours come from daisyUI's variables, so they follow the theme with no
// reconfiguring when it changes.
const theme = EditorView.theme({
	"&": { height: "100%", backgroundColor: "transparent", color: "var(--color-base-content)", fontSize: "13px" },
	"&.cm-focused": { outline: "none" },
	".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", overflow: "auto" },
	".cm-content": { caretColor: "var(--color-base-content)" },
	".cm-cursor": { borderLeftColor: "var(--color-base-content)" },
	".cm-gutters": { backgroundColor: "transparent", border: "none", color: "color-mix(in oklab, var(--color-base-content) 40%, transparent)" },
	".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "color-mix(in oklab, var(--color-base-content) 5%, transparent)" },
	"&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
		backgroundColor: "color-mix(in oklab, var(--color-primary) 30%, transparent)",
	},
	".cm-tooltip": { backgroundColor: "var(--color-base-200)", color: "var(--color-base-content)", border: "1px solid var(--color-base-300)" },
	".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--color-primary)", color: "var(--color-primary-content)" },
});

const highlight = HighlightStyle.define([
	{ tag: tags.keyword, color: "var(--color-primary)" },
	{ tag: [tags.string, tags.special(tags.string)], color: "var(--color-success)" },
	{ tag: [tags.number, tags.bool, tags.null], color: "var(--color-warning)" },
	{ tag: [tags.lineComment, tags.blockComment], color: "color-mix(in oklab, var(--color-base-content) 50%, transparent)", fontStyle: "italic" },
	{ tag: tags.typeName, color: "var(--color-accent)" },
]);

function mount(panel) {
	const textarea = panel.querySelector("textarea");
	const view = new EditorView({
		parent: textarea.form,
		extensions: [
			Prec.highest(keymap.of([
				{ key: "Mod-Enter", run: () => (textarea.form.requestSubmit(), true) },
				{ key: "Mod-Shift-f", run: () => (formatSQL(), true) },
			])),
			basicSetup,
			language.of(sqlLanguage()),
			PostgreSQL.language.data.of({ autocomplete: columnCompletions }),
			theme,
			syntaxHighlighting(highlight),
			placeholder(`select 1;  (${isMac ? "⌘" : "Ctrl+"}Enter to run)`),
			EditorView.updateListener.of((update) => {
				if (!update.docChanged) return;
				textarea.value = update.state.doc.toString();
				saveTabs();
			}),
		],
	});
	views.set(panel.dataset.tab, view);
	const height = localStorage.getItem(sizeVars.height);
	if (height) textarea.form.style.setProperty(sizeVars.height, `${height}px`);
	// Restored tabs open behind, so whatever was chosen meanwhile stays in front.
	if (restoring) setBehind(panel, true);
	else selectTab(panel.dataset.tab);
}

// Puts a query tab's panel behind, or back in front: app.css moves it off screen.
function setBehind(panel, behind) {
	const results = panel.querySelector("main");
	if (behind) {
		panel.setAttribute("aria-hidden", "true");
		results.tabIndex = -1; // Chromium lets Tab reach anything that scrolls
	} else {
		panel.removeAttribute("aria-hidden");
		results.removeAttribute("tabindex");
	}
}

// Selecting all, or dragging past the results, would take in the rows of tabs
// behind, so it stops at the panel showing.
document.addEventListener("selectionchange", () => {
	const selection = getSelection();
	const behind = [...document.querySelectorAll("[data-tab][aria-hidden] > main")];
	if (selection.isCollapsed || !behind.some((results) => selection.containsNode(results, true))) return;
	const panel = document.querySelector("#panels > :not([hidden], [aria-hidden])");
	const { startContainer, startOffset, endContainer, endOffset } = selection.getRangeAt(0);
	const start = panel.contains(startContainer) ? [startContainer, startOffset] : [panel, 0];
	const end = panel.contains(endContainer) ? [endContainer, endOffset] : [panel, panel.childNodes.length];
	selection.setBaseAndExtent(...start, ...end);
});

// The server tools, which open as tabs of their own beside the query tabs.
const tools = ["activity", "health", "backups", "history", "psql"];

// Selects a query tab or a tool. activeTab stays a query tab, as the
// editor's commands act on it.
function selectTab(id) {
	const tool = tools.includes(id);
	if (!tool) activeTab = id;
	for (const panel of document.querySelectorAll("[data-tool-panel]")) panel.hidden = panel.id !== `${id}-panel`;
	for (const panel of document.querySelectorAll("[data-tab]")) setBehind(panel, tool || panel.dataset.tab !== id);
	for (const button of document.querySelectorAll("[data-tool-button]")) button.setAttribute("aria-pressed", button.dataset.toolButton === id);
	for (const tab of document.querySelectorAll("[data-tab-button]")) {
		const active = tab.dataset.tabButton === id;
		tab.classList.toggle("tab-active", active);
		tab.querySelector("[role=tab]")?.setAttribute("aria-selected", active);
	}
	if (!tool) views.get(id).focus();
	else if (document.activeElement.closest("[data-tab]")) document.activeElement.blur(); // or keys still reach the editor
}

// The tool showing, if any, and whether a tool's tab is open at all.
const toolShowing = () => tools.find((tool) => !document.querySelector(`#${tool}-panel`).hidden);
const toolOpen = (tool) => !document.querySelector(`#${tool}-tab`).hidden;

function openTool(tool) {
	document.querySelector(`#${tool}-tab`).hidden = false;
	selectTab(tool);
}

async function closeTab(id) {
	if (tools.includes(id)) {
		if (id === "psql") endPsql();
		document.querySelector(`#${id}-tab`).hidden = true;
		if (toolShowing() === id) selectTab(activeTab);
		return;
	}
	if (views.size === 1) return;
	if (inTransaction(id)) {
		if (!(await ask("This tab has an open transaction. Close it and roll the transaction back?"))) return;
	} else if (views.get(id).state.doc.length > 0 && !(await ask("Close this tab and discard its SQL?", true))) return;
	await removeTab(id);
	if (activeTab === id) {
		activeTab = [...views.keys()].at(-1);
		if (!toolShowing()) selectTab(activeTab);
	}
	saveTabs();
}

const closeActiveTab = () => closeTab(toolShowing() ?? activeTab);

// Runs a menu command, unless a dialog is open and it would act behind that.
function fromMenu(action) {
	if (!document.querySelector("dialog[open]")) action();
}

async function removeTab(id) {
	await fetch(`/tabs/${id}`, { method: "DELETE" });
	views.get(id).destroy();
	views.delete(id);
	tabQueries.delete(id);
	document.querySelector(`[data-tab="${id}"]`).remove();
	document.querySelector(`[data-tab-button="${id}"]`).remove();
}

// Whether a tab's last run left a transaction open, by its final summary.
// Closing the tab, or connecting elsewhere, rolls it back.
const inTransaction = (id) => [...document.querySelectorAll(`#results-${id} [data-summary]`)].at(-1)?.hasAttribute("data-in-transaction") ?? false;
const openTransactions = () => [...views.keys()].filter(inTransaction).length;

// There's always a tab, so the first one stays, emptied.
async function closeAllTabs() {
	const hasSQL = [...views.values()].some((view) => view.state.doc.length > 0);
	if (openTransactions() > 0) {
		if (!(await ask("A tab has an open transaction. Close all tabs and roll it back?"))) return;
	} else if (hasSQL && !(await ask("Close all tabs and discard their SQL?", true))) return;
	const [kept, ...others] = views.keys();
	await Promise.all(others.map(removeTab));
	await fetch(`/tabs/${kept}`, { method: "DELETE" }); // ends its session, and any query running in it
	setText(views.get(kept), "");
	tabQueries.delete(kept);
	document.querySelector(`#results-${kept}`).replaceChildren();
	document.querySelector("#notice").replaceChildren();
	selectTab(kept);
	saveTabs();
}

// openDialog shows a dialog as a modal. Not showModal, which restyles everything
// behind it: half a second for thousands of rows. The dialog's backdrop covers
// the page, and the listeners below do the rest of what a modal does.
function openDialog(dialog) {
	// One at a time: without a top layer, a later one could open underneath.
	for (const other of document.querySelectorAll("dialog[open]")) if (other !== dialog) other.close();
	dialog.setAttribute("aria-modal", "true");
	dialog.show();
	// WebKit leaves the focus behind it.
	controlsIn(dialog)[0].focus();
}

// The controls Tab moves between, leaving out hidden ones.
const controlsIn = (dialog) => [...dialog.querySelectorAll(".modal-box :is(button, input, select, textarea):enabled")].filter((el) => el.getClientRects().length > 0);

// Escape closes the open dialog, and Tab stays in it.
document.addEventListener("keydown", (event) => {
	const dialog = document.querySelector("dialog[open]");
	if (!dialog || event.isComposing) return;
	if (event.key === "Escape") {
		event.preventDefault();
		dialog.close();
	} else if (event.key === "Tab") {
		event.preventDefault();
		const controls = controlsIn(dialog);
		const at = controls.indexOf(document.activeElement);
		controls.at(event.shiftKey ? Math.max(at, 0) - 1 : (at + 1) % controls.length).focus();
	}
});

// Nothing behind an open dialog can take the focus, so nor can it take the keys.
document.addEventListener("focusin", (event) => {
	const dialog = document.querySelector("dialog[open]");
	if (dialog && !dialog.contains(event.target)) controlsIn(dialog)[0].focus();
});

// ask shows the confirm dialog and resolves to whether the user continued.
// Not confirm(), which webviews don't have to implement. Enter means Cancel
// unless enterContinues: a held ⌘+Enter mustn't wave through a risky query.
function ask(message, enterContinues = false) {
	const dialog = document.querySelector("#confirm");
	document.querySelector("#confirm-text").textContent = message;
	dialog.returnValue = "";
	openDialog(dialog);
	if (enterContinues) dialog.querySelector("button[value=yes]").focus();
	return new Promise((resolve) => {
		dialog.addEventListener("close", () => resolve(dialog.returnValue === "yes"), { once: true });
	});
}

// askParams asks for the values of names, offering the last ones used, and
// resolves to them by name, or to nothing if cancelled.
function askParams(names) {
	const saved = JSON.parse(localStorage.getItem("params") ?? "{}");
	const dialog = document.querySelector("#params");
	const inputs = names.map((name) => {
		const input = document.createElement("input");
		input.className = "input input-sm w-full focus:outline-1 focus:outline-offset-0";
		input.id = `param-${name}`;
		input.autocomplete = "off";
		input.spellcheck = false;
		input.value = saved[name] ?? "";
		return input;
	});
	const labels = names.map((name, i) => {
		const label = document.createElement("label");
		label.className = "block text-xs text-base-content/50 mt-3 mb-1 font-mono";
		label.htmlFor = inputs[i].id;
		label.textContent = `:${name}`;
		return [label, inputs[i]];
	});
	document.querySelector("#params-fields").replaceChildren(...labels.flat());
	dialog.returnValue = "";
	openDialog(dialog);
	inputs[0].select();
	return new Promise((resolve) => {
		dialog.addEventListener(
			"close",
			() => {
				if (dialog.returnValue !== "yes") return resolve();
				const values = Object.fromEntries(names.map((name, i) => [name, inputs[i].value]));
				localStorage.setItem("params", JSON.stringify({ ...saved, ...values }));
				resolve(values);
			},
			{ once: true },
		);
	});
}

const saveTabs = () => localStorage.setItem("tabs", JSON.stringify([...views.values()].map((view) => view.state.doc.toString())));

function setText(view, text) {
	view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
}

// Each htmx.ajax names its own source: without one they all share <body>, and
// htmx then queues a second request but resolves its promise at once, so
// awaiting newTab while a tool loaded went on before the tab existed.
const newTab = async () => {
	await htmx.ajax("POST", "/tabs", { source: "#panels", target: "#panels", swap: "beforeend" });
	mountNewPanels();
};

// Brings back the SQL from last time, one tab each. A page load always starts
// with a single empty tab from the server.
let restoring = false;

async function restoreTabs() {
	mountNewPanels();
	restoreSizes();
	const saved = JSON.parse(localStorage.getItem("tabs") ?? "[]").filter(Boolean);
	restoring = true;
	try {
		for (const [i, text] of saved.entries()) {
			if (i > 0) await newTab();
			setText([...views.values()].at(-1), text);
		}
	} finally {
		restoring = false;
	}
	// The first tab, unless another was clicked meanwhile, or a tool opened.
	if (!toolShowing()) selectTab(activeTab);
}

function mountNewPanels() {
	for (const panel of document.querySelectorAll("[data-tab]")) {
		if (!views.has(panel.dataset.tab)) mount(panel);
	}
}

// Shows text in the current tab if it's empty, otherwise in a new one, so
// browsing the tree never loses SQL.
async function openSQL(text) {
	if (views.get(activeTab).state.doc.length > 0) await newTab();
	setText(views.get(activeTab), text);
	tabQueries.delete(activeTab); // an emptied tab could still name its saved query; callers opening one set it again
	selectTab(activeTab); // from behind a tool, if one is showing
}

// sqlToRun is what a tab's buttons act on: the selection if there is one.
function sqlToRun(elt) {
	const { state } = views.get(elt.closest("[data-tab]").dataset.tab);
	const { from, to, empty } = state.selection.main;
	return empty ? state.doc.toString() : state.sliceDoc(from, to);
}

function formatSQL() {
	const view = views.get(activeTab);
	const notice = document.querySelector("#notice");
	notice.textContent = "";
	try {
		setText(view, formatDialect(view.state.doc.toString(), { dialect: postgresql, keywordCase: "lower", paramTypes: { named: [":"] } }));
	} catch (error) {
		notice.textContent = `Could not format: ${error.message}`;
	}
}

// Each tool opens its tab, or goes to it, and refreshes it now. Given a class
// for it, a spinner shows meanwhile, for the ones that can take a moment.
async function showTool(tool, spinner) {
	const body = document.querySelector(`#${tool}-body`);
	if (spinner !== undefined) body.innerHTML = `<span class="loading loading-spinner loading-sm ${spinner}"></span>`;
	openTool(tool);
	await htmx.ajax("GET", `/${tool}`, { source: body, target: body });
}
const showBackups = () => showTool("backups");
const showActivity = () => showTool("activity");
// The checks can take a moment on a big database.
const showHealth = () => showTool("health", "");
const showHistory = () => showTool("history", "m-3").then(() => document.querySelector("#history-search")?.focus());

// psql, in a terminal in its tab. Its output comes by asking again as each
// response arrives, as the app's window can't do WebSockets, and keys and
// sizes go back as posts.
let term, fit, psqlExited, typed = "", typing = false;

async function showPsql() {
	openTool("psql");
	if (term) return term.focus();
	const t = (term = new Terminal({ fontFamily: "ui-monospace, Menlo, monospace", fontSize: 12, theme: termTheme() }));
	fit = new FitAddon();
	t.loadAddon(fit);
	t.open(document.querySelector("#psql-term"));
	fit.fit();
	t.onResize(({ cols, rows }) => fetch(`/psql/size?cols=${cols}&rows=${rows}`, { method: "POST" }));
	t.onData((data) => {
		if (!psqlExited) return type(data);
		psqlExited = false;
		runPsql(t);
	});
	t.focus();
	await runPsql(t);
}

// Starts psql if it isn't running, and shows what it writes until it exits.
async function runPsql(t) {
	const res = await fetch("/psql", { method: "POST" });
	if (res.status !== 204) {
		document.querySelector("#status").innerHTML = await res.text();
		return closeTab("psql");
	}
	fetch(`/psql/size?cols=${t.cols}&rows=${t.rows}`, { method: "POST" });
	// Each response is what psql wrote since the last, until none once it
	// exits. Not one long stream, as WebKit can hold back a stream's tail.
	for (let res; (res = await fetch("/psql/out")).status === 200; ) {
		if (t !== term) return; // its tab closed
		t.write(new Uint8Array(await res.arrayBuffer()));
	}
	if (t !== term) return;
	t.write("\r\n[psql has exited: press a key to start it again]\r\n");
	psqlExited = true;
}

// Sends keys one post at a time, so they arrive in order.
async function type(data) {
	typed += data;
	if (typing) return;
	typing = true;
	while (typed) {
		const body = typed;
		typed = "";
		await fetch("/psql/in", { method: "POST", body }).catch(() => {});
	}
	typing = false;
}

function endPsql() {
	term?.dispose();
	term = fit = undefined;
	psqlExited = false;
	fetch("/psql", { method: "DELETE" });
}

// xterm wants colours it can parse, and the theme's are oklch, so this reads
// one back from a canvas as rgba.
function themeColor(name, alpha = 1) {
	const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d");
	ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(name);
	ctx.fillRect(0, 0, 1, 1);
	const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
	return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}
const termTheme = () => ({
	background: themeColor("--color-base-100"),
	foreground: themeColor("--color-base-content"),
	cursor: themeColor("--color-base-content"),
	selectionBackground: themeColor("--color-primary", 0.3),
});
new ResizeObserver(() => fit?.fit()).observe(document.querySelector("#psql-term"));
const retheme = () => term && (term.options.theme = termTheme());
new MutationObserver(retheme).observe(document.documentElement, { attributeFilter: ["data-theme"] });
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", retheme);

// Shows a view in the sidebar: "tree", or "queries", which reloads its list
// each time, as files can change in Finder meanwhile.
function showSidebar(name) {
	for (const view of document.querySelectorAll("[data-sidebar]")) view.hidden = view.dataset.sidebar !== name;
	for (const button of document.querySelectorAll("[data-sidebar-button]")) button.setAttribute("aria-pressed", button.dataset.sidebarButton === name);
	localStorage.setItem("sidebar", name);
	if (name === "queries") return htmx.ajax("GET", "/queries", { source: "#queries-body", target: "#queries-body" });
}

const showQueries = () => showSidebar("queries");

// Which saved query each tab holds, to offer its name when saving again.
const tabQueries = new Map();

async function useQuery(event, el) {
	await useDefinition(event, el);
	tabQueries.set(activeTab, el.dataset.name);
}

// Saves with the app's Save dialog, or the page's own in a browser.
async function saveQuery() {
	selectTab(activeTab); // ⌘S over a tool saves the query tab, so show it
	const tab = activeTab;
	const name = tabQueries.get(tab) ?? "";
	const text = views.get(tab).state.doc.toString();
	const res = await fetch("/queries/choose", { method: "POST", body: new URLSearchParams({ name, text }) });
	if (res.status === 501) {
		showSaveQuery(name, text);
		return;
	}
	if (res.status === 204) return;
	const answer = (await res.text()).trim();
	document.querySelector("#notice").textContent = res.ok ? `Saved ${answer}` : answer;
	if (res.ok) {
		// Somewhere outside the folder isn't a name it can be offered under.
		if (answer.startsWith("/")) tabQueries.delete(tab);
		else tabQueries.set(tab, answer);
		if (localStorage.getItem("sidebar") === "queries") showSidebar("queries");
	}
}

// Opens a .sql file from anywhere with the app's Open dialog.
async function openQueryFile() {
	const notice = document.querySelector("#notice");
	const res = await fetch("/queries/pick", { method: "POST" });
	if (res.status === 204) return;
	if (!res.ok) {
		notice.textContent = res.status === 501 ? "Opening a file needs the app: use Saved queries here." : (await res.text()).trim();
		return;
	}
	const { name, text } = await res.json();
	await openSQL(text);
	if (!name.startsWith("/")) tabQueries.set(activeTab, name);
}

function showSaveQuery(name, text) {
	document.querySelector("#save-name").value = name;
	document.querySelector("#save-text").value = text;
	document.querySelector("#save-status").replaceChildren();
	openDialog(document.querySelector("#save-query"));
}

document.addEventListener("query-saved", () => {
	document.querySelector("#save-query").close();
	if (localStorage.getItem("sidebar") === "queries") showSidebar("queries");
	const name = document.querySelector("#save-name").value.trim().replace(/\.sql$/, "");
	tabQueries.set(activeTab, name);
	document.querySelector("#notice").textContent = `Saved ${name}`;
});

// Whether the list can refresh: only while showing. Not under a dialog:
// replacing the row behind a confirm would lose its Terminate. Nor while
// text is being selected.
const activityLive = () => toolShowing() === "activity" && !document.querySelector("dialog[open]") && getSelection().isCollapsed;

function showRestore(button) {
	const { file, name, service } = button.dataset;
	document.querySelector("#restore-backup").textContent = file;
	document.querySelector("#restore-service").textContent = service;
	document.querySelector("#restore-file").value = file;
	document.querySelector("#restore-name").value = name;
	openDialog(document.querySelector("#restore"));
}

function showReplace(button) {
	const { file, database, other } = button.dataset;
	document.querySelector("#replace-database").textContent = database;
	document.querySelector("#replace-file").textContent = file;
	document.querySelector("#replace-file-value").value = file;
	document.querySelector("#replace-other").hidden = other !== "true";
	document.querySelector("#replace-confirm").value = "";
	checkReplace();
	openDialog(document.querySelector("#replace"));
}

function checkReplace() {
	const typed = document.querySelector("#replace-confirm").value;
	document.querySelector("#replace-submit").disabled = typed !== document.querySelector("#replace-database").textContent;
}

const closeReplace = () => document.querySelector("#replace").close();
const closeRestore = () => document.querySelector("#restore").close();

// chooseHistory marks the History entry whose detail is showing. The form
// keeps its id, so the list still marks it after reloading.
function chooseHistory(button) {
	button.form.selected.value = button.dataset.id;
	for (const row of button.closest("tbody").querySelectorAll("tr[aria-current]")) row.removeAttribute("aria-current");
	button.closest("tr").setAttribute("aria-current", "true");
}

// sortHistory sorts the History list by a column's key, "" being last run.
function sortHistory(button, by) {
	const form = button.closest("form");
	form.sort.value = by;
	htmx.trigger(form, "input");
}

let openCell;

function showCell(td) {
	openCell = td;
	const text = td.hasAttribute("data-null") ? "NULL" : td.textContent;
	let shown = text;
	if (/^\s*[{[]/.test(text)) {
		try {
			shown = JSON.stringify(JSON.parse(text), null, 2);
		} catch {
			// Not JSON after all: show it as it is.
		}
	}
	document.querySelector("#cell-text").textContent = shown;
	// Only a column straight from a table can be updated.
	const fromTable = Boolean(headerOf(td).dataset.table);
	for (const button of document.querySelectorAll("#cell [data-update]")) button.hidden = !fromTable;
	// Focuses the dialog, as a button's focus ring looks like a selection.
	const cell = document.querySelector("#cell");
	openDialog(cell);
	cell.focus();
}

const headerOf = (td) => td.closest("table").tHead.rows[0].cells[td.cellIndex];

// updateCell opens an update for the open cell, or its row, in a new tab.
async function updateCell(wholeRow) {
	const td = openCell;
	const res = await fetch(`/table?oid=${encodeURIComponent(headerOf(td).dataset.table)}`);
	const headers = [...td.closest("table").tHead.rows[0].cells].map((th) => ({ table: th.dataset.table, attr: th.dataset.attr }));
	const row = [...td.parentElement.cells].map((cell) => ({ text: cell.textContent, null: cell.hasAttribute("data-null") }));
	const { sql, error } = res.ok ? updateSQL(await res.json(), headers, row, td.cellIndex, wholeRow) : { error: (await res.text()).trim() };
	// Closed either way, so the status bar's message isn't hidden behind it.
	document.querySelector("#cell").close();
	if (sql) await openSQL(sql);
	document.querySelector("#notice").textContent = error ?? "Edit the values, then Run";
}

const cellValue = (td) => (td.hasAttribute("data-null") ? "" : td.textContent);

// rowJSON is a row as an object keyed by column name, NULL as null. Columns
// with no name (Activity's buttons) are left out; a repeated name gets " 2".
function rowJSON(tr) {
	const names = [...tr.closest("table").querySelectorAll("thead th")].map((th) => th.textContent.trim());
	const row = {};
	for (const [i, td] of [...tr.cells].entries()) {
		let name = names[i];
		if (!name) continue;
		for (let n = 2; Object.hasOwn(row, name); n++) name = `${names[i]} ${n}`;
		row[name] = td.hasAttribute("data-null") ? null : td.textContent;
	}
	return JSON.stringify(row, null, 2);
}

// Closes once copied, saying so in the status bar; stays open if it failed.
async function copyCell(button, wholeRow) {
	const text = wholeRow ? rowJSON(openCell.parentElement) : cellValue(openCell);
	if (!(await copy(button, text))) return;
	document.querySelector("#cell").close();
	document.querySelector("#notice").textContent = wholeRow ? "Copied the row as JSON" : "Copied the value";
}
const copyPlan = (button) => copy(button, button.dataset.plan);
const copyFrom = (button) => copy(button, button.dataset.copy);

async function copy(button, text) {
	let copied = true;
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		// The clipboard API needs a secure context, which a webview's scheme may not count as.
		const scratch = document.createElement("textarea");
		scratch.value = text;
		(button.closest("dialog") ?? document.body).append(scratch);
		scratch.select();
		copied = document.execCommand("copy");
		scratch.remove();
	}
	// An icon changes in place, so the button keeps its size; text-only buttons say so.
	const icon = button.querySelector("[data-lucide]");
	if (icon) {
		const name = (button.dataset.icon ??= icon.dataset.lucide);
		setIcon(icon, copied ? "check" : "x");
		setTimeout(() => setIcon(button.querySelector("[data-lucide]"), name), 1000);
	} else {
		const label = (button.dataset.label ??= button.textContent);
		button.textContent = copied ? "Copied" : "Copy failed";
		setTimeout(() => (button.textContent = label), 1000);
	}
	return copied;
}

// setIcon swaps a drawn icon for another, keeping its sizing classes.
function setIcon(icon, name) {
	const i = document.createElement("i");
	i.dataset.lucide = name;
	i.className = [...icon.classList].filter((c) => !c.startsWith("lucide")).join(" ");
	icon.replaceWith(i);
	drawIcons(i);
}

// Tree buttons sit inside a <summary>: preventDefault stops them also toggling it.
function useSQL(event, el) {
	event.preventDefault();
	openSQL(el.dataset.sql);
}

async function useDefinition(event, el) {
	event.preventDefault();
	const res = await fetch(el.dataset.url);
	const text = await res.text();
	await openSQL(res.ok ? text : `-- ${text.trim().replaceAll("\n", "\n-- ")}`);
}

// Reloads what the editors complete from, after a connect or refresh.
async function loadSchema() {
	completions = await (await fetch("/completions")).json();
	completions.quote = new Set(completions.quote); // looked up for every column offered
	for (const view of views.values()) view.dispatch({ effects: language.reconfigure(sqlLanguage()) });
}

function resetTree() {
	document.querySelector("#tree-search").value = "";
	loadSchema();
}

// Drag bars, rather than CSS resize: WebKit's corner handle can't be relied on
// with an editor filling the box. Each sizes the element just before it, and the
// same one in every tab, so all the editors stay the same height. Set on those
// rather than the root, as a variable there restyles every result cell.
const sizeVars = { height: "--editor-height", width: "--sidebar-width" };

function resize(bar, size) {
	const box = bar.previousElementSibling;
	const prop = bar.dataset.resize;
	const room = prop === "height" ? box.parentElement.clientHeight : box.parentElement.clientWidth;
	const px = Math.max(MIN_PANE, Math.min(size, room - 2 * MIN_PANE));
	for (const each of document.querySelectorAll(`[data-resize=${prop}]`)) {
		each.previousElementSibling.style.setProperty(sizeVars[prop], `${px}px`);
	}
	localStorage.setItem(sizeVars[prop], px);
}

function restoreSizes() {
	for (const bar of document.querySelectorAll("[data-resize]")) {
		const saved = Number(localStorage.getItem(sizeVars[bar.dataset.resize]));
		if (saved) resize(bar, saved);
	}
}

function sizeOf(bar) {
	return bar.previousElementSibling.getBoundingClientRect()[bar.dataset.resize];
}

document.addEventListener("pointerdown", (event) => {
	const bar = event.target.closest("[data-resize]");
	if (!bar) return;
	event.preventDefault();
	bar.focus();
	const axis = bar.dataset.resize === "height" ? "clientY" : "clientX";
	const start = event[axis];
	const startSize = sizeOf(bar);
	const move = (e) => resize(bar, startSize + e[axis] - start);
	const stop = () => {
		window.removeEventListener("pointermove", move);
		window.removeEventListener("pointerup", stop);
		window.removeEventListener("pointercancel", stop);
	};
	window.addEventListener("pointermove", move);
	window.addEventListener("pointerup", stop);
	window.addEventListener("pointercancel", stop);
});

document.addEventListener("keydown", (event) => {
	const bar = event.target.closest?.("[data-resize]");
	const step = { ArrowDown: 20, ArrowRight: 20, ArrowUp: -20, ArrowLeft: -20 }[event.key];
	if (!bar || !step) return;
	event.preventDefault();
	resize(bar, sizeOf(bar) + step);
});

Object.assign(window, { toolOpen, showSidebar, fromMenu, newTab, closeActiveTab, selectTab, closeTab, closeAllTabs, useSQL, useDefinition, resetTree, formatSQL, showHistory, chooseHistory, sortHistory, showQueries, useQuery, openQueryFile, saveQuery, showActivity, showHealth, showPsql, activityLive, showBackups, showRestore, closeRestore, showReplace, checkReplace, closeReplace, copyCell, updateCell, copyPlan, copyFrom });

// Wails holds back the menu's commands until its runtime says the page is ready.
// This page doesn't load that runtime, so it says so itself: through WebKit on
// macOS, and WebView2 on Windows.
window.webkit?.messageHandlers?.external?.postMessage("wails:runtime:ready");
window.chrome?.webview?.postMessage("wails:runtime:ready");

document.addEventListener("click", (event) => {
	const tr = event.target.closest?.(".results tr[data-row]");
	if (!tr || event.target.closest("button") || !getSelection().isCollapsed) return;
	for (const row of tr.closest("table").querySelectorAll("tr[aria-current]")) row.removeAttribute("aria-current");
	tr.setAttribute("aria-current", "true");
	// The row's number isn't in a cell, so clicking it only marks the row.
	const td = event.target.closest("td");
	if (td) showCell(td);
});

// The values given for each tab's :names, for htmx:configRequest to use. Export
// asks before its Save dialog, so they have to wait for its second request.
const paramValues = new Map();

// check asks the server about sql before it runs. If it can't, the query
// itself fails too, so there's nothing to warn about.
async function check(sql) {
	try {
		const response = await fetch("/check", { method: "POST", body: new URLSearchParams({ sql }) });
		return response.ok ? await response.json() : {};
	} catch {
		return {};
	}
}

// <details> menus only close by clicking their own button, unlike a real menu.
const closeMenus = (except) => {
	for (const menu of document.querySelectorAll("details.dropdown[open]")) {
		if (!menu.contains(except)) menu.open = false;
	}
};
document.addEventListener("click", (event) => closeMenus(event.target));
document.addEventListener("keydown", (event) => event.key === "Escape" && closeMenus());

// Sends the selection rather than the whole editor, and what was typed for History.
document.addEventListener("htmx:configRequest", (event) => {
	const { elt, formData, path } = event.detail;
	if (!formData.has("sql")) return;
	const sql = sqlToRun(elt);
	formData.set("sql", fillParams(sql, paramValues.get(elt.closest("[data-tab]").dataset.tab) ?? {}));
	if (path === "/query" && sql.trim()) formData.set("typed", sql.trim());
	// htmx sends the last button clicked, and WebKit never moves focus off it
	// for htmx to forget, so ⌘Enter after Explain would explain again.
	if (path === "/query") {
		const submitter = event.detail.triggeringEvent?.submitter;
		if (submitter?.name === "explain") formData.set("explain", submitter.value);
		else formData.delete("explain");
	}
});

// Counts up beside Running…, to tell a slow query from a stuck one.
document.addEventListener("htmx:beforeSend", (event) => {
	const { elt } = event.detail;
	const timer = elt.closest?.("[data-tab]")?.querySelector(".timer");
	if (!timer || !event.detail.requestConfig.formData?.has("sql")) return;
	clearInterval(timer.interval);
	const start = performance.now();
	timer.textContent = "";
	timer.interval = setInterval(() => (timer.textContent = `${((performance.now() - start) / 1000).toFixed(1)}s`), 100);
});

// Only what started the timer stops it: choosing where to export finishes just
// after the export itself has started.
document.addEventListener("htmx:afterRequest", (event) => {
	const timer = event.detail.elt.closest?.("[data-tab]")?.querySelector(".timer");
	if (timer && event.detail.requestConfig?.formData?.has("sql")) clearInterval(timer.interval);
});

// A History note saves as its box loses focus, so the box shows that it did,
// briefly, or that it didn't, until it does.
document.addEventListener("htmx:afterRequest", (event) => {
	const box = event.detail.elt;
	if (!box.matches?.("#history-detail textarea[name=note]")) return;
	const saved = event.detail.successful;
	box.classList.toggle("textarea-error", !saved);
	box.classList.toggle("textarea-success", saved);
	if (saved) setTimeout(() => box.classList.remove("textarea-success"), 1500);
});

// Runs before htmx sends a query, for the ones worth a second thought.
document.addEventListener("htmx:confirm", (event) => {
	const { elt, triggeringEvent } = event.detail;
	if (elt.dataset?.confirm) {
		event.preventDefault();
		ask(elt.dataset.confirm).then((ok) => ok && event.detail.issueRequest(true));
		return;
	}
	// Connecting elsewhere, from the picker or a job's Connect, closes every tab's session.
	if (elt.matches("[hx-post='/connect']") && openTransactions() > 0) {
		event.preventDefault();
		ask("A tab has an open transaction. Reconnect and roll it back?").then((ok) => {
			if (ok) event.detail.issueRequest(true);
			else htmx.ajax("GET", "/services", { source: "#service-picker", target: "#service-picker" }); // back to the current one
		});
		return;
	}
	const isQuery = elt.matches("form[hx-post='/query']");
	if (!isQuery && !elt.matches("[hx-post='/export/choose']")) return;
	const sql = sqlToRun(elt);
	if (!sql.trim()) {
		event.preventDefault();
		document.querySelector("#notice").textContent = isQuery ? "Nothing to run" : "Nothing to export";
		return;
	}
	const names = paramNames(sql);
	if (!isQuery && names.length === 0) return;
	event.preventDefault();
	(async () => {
		const tab = elt.closest("[data-tab]").dataset.tab;
		const values = names.length > 0 ? await askParams(names) : {};
		if (!values) return;
		if (isQuery) {
			// Filled in, as :names aren't SQL the server can parse.
			const { everyRow } = await check(fillParams(sql, values));
			const warning = warningFor(triggeringEvent?.submitter?.value, everyRow);
			if (warning && !(await ask(warning))) return;
		}
		paramValues.set(tab, values);
		event.detail.issueRequest(true);
	})();
});

htmx.onLoad((elt) => {
	mountNewPanels();
	drawIcons(elt);
});
document.addEventListener("DOMContentLoaded", () => {
	if (localStorage.getItem("sidebar") === "queries") showSidebar("queries");
	restoreTabs();
	loadSchema();
	reconnect();
});
document.addEventListener("connected", (event) => {
	// A job's Replace says connected too, with no name, as it's the same one.
	if (event.detail?.value) localStorage.setItem("service", event.detail.value);
	resetTree();
});

// Picks up the last service, unless it has gone from the service file. A
// database on one is saved as service/database, which isn't an option itself.
function reconnect() {
	const select = document.querySelector("select[name=service]");
	const saved = localStorage.getItem("service");
	if (select.value || !saved) return;
	const has = (value) => [...select.options].some((option) => option.value === value);
	if (!has(saved) && !(saved.includes("/") && has(saved.slice(0, saved.lastIndexOf("/"))))) return;
	htmx.ajax("POST", "/connect", { target: "#status", values: { service: saved } });
}
