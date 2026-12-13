import * as r from "./raven";
import { RavenError } from "./errors";
import { applyHandlers, controlledSync, eventScope, forgetHandlers, setVirtualItems, virtualItemsOf } from "./events";
import { applyPlotData, checkPlotData, restorePlotData } from "./plot";
import { CLEARED, resolveProps, type RavenProps, type ResolvedProps, type TreeItem } from "./props";

/** Runs a function, and keeps its failure with the others, to go on with what must be done. */
function attempt(failures: unknown[], run: () => void): void {
	try {
		run();
	} catch (error) {
		failures.push(error);
	}
}

/** Throws the first of some failures, once all that could run has run. */
function throwFirst(failures: readonly unknown[]): void {
	if (failures.length > 0) {
		throw failures[0];
	}
}

/** The host type of a widget Raven made and an adapter only places: `adopt`. */
export const ADOPTED_TAG = "raven-tsx:adopted";

/**
 * Where a node is. `pending`: the framework rendered it, and it is only props and children here,
 * with nothing in Raven, as the framework may throw that render away. `live`: it is placed, and
 * Raven made it. `gone`: it was deleted, or could not be made.
 */
type NodeState = "pending" | "live" | "gone";

/** The nodes Raven made in this batch of changes, whose attributes that need a parent wait for its end. */
const placedInThisBatch: WidgetInstance[] = [];

/**
 * Ends a batch of changes, what an adapter calls once all of it is placed: React at the end of a
 * commit. The nodes made during the batch get their attributes that need a parent, as they have one now.
 */
export function finishPlacing(): void {
	const placed = placedInThisBatch.splice(0);
	for (const instance of placed) {
		instance.applyParentAttributes();
	}
	// (then what waited for them to be placed, user code: a ref. All of it, then the first failure)
	const failures: unknown[] = [];
	for (const instance of placed) {
		attempt(failures, () => instance.runPlaced());
	}
	throwFirst(failures);
}

/** What a framework's tree is made of: a widget, or a window, which is no widget of its parent. */
export interface HostNode {
	readonly tag: string;
	/** The widget to put in a parent, or null for a window, which stands by itself. */
	readonly nativeWidget: r.Rid | null;
	/** Whether Raven has it: made, and not deleted. A window open whose function threw still is. */
	readonly placed: boolean;
	/** Says who holds it. */
	setParent(parent: WidgetInstance | null): void;
	/**
	 * Makes it in Raven, with what it holds, when it is placed: what a framework renders and then
	 * throws away (an error, a render done again) never reaches Raven. Throws, leaving nothing in
	 * Raven, when Raven cannot make it.
	 */
	materialize(): void;
	update<Child>(props: RavenProps<Child>): void;
	applyParentAttributes(): void;
	append(child: HostNode): void;
	/** Adds a child while this new node is rendered, in its props only: Raven gets it at `materialize`. */
	appendInitial(child: HostNode): void;
	insertBefore(child: HostNode, before: HostNode): void;
	/** Takes a child out without deleting it: a framework may place it again, here or elsewhere. */
	release(child: HostNode): void;
	remove(child: HostNode): void;
	/** Forgets the handlers of this node and of everything under it. */
	forgetTree(): void;
	/**
	 * Gives back the handlers `forgetTree` took, to what is still alive: a cleanup run while its tree
	 * was deleted placed it elsewhere. Nothing to do for a node never forgotten.
	 */
	rememberTree(): void;
	/** Deletes it, after its parent let it go. */
	dispose(): void;
	/** Closes the windows in this tree, keeping them to open again: what holds them left the tree, alive. */
	closeWindows(): void;
	/** Opens the windows in this tree that are closed: what holds them is placed again. */
	openWindows(): void;
}

/** How to read the value a widget holds by itself, for the attribute that sets it. */
interface ControlledValue {
	readonly attribute: string;
	/** The value of the widget, as the attribute would be written. */
	readonly read: (widget: r.Rid) => string;
	/** Whether the widget already holds a value, when `sameValue` is not the way to tell. */
	readonly same?: ((held: string, wanted: string) => boolean) | undefined;
	/**
	 * The user changes it without an event that says so, or it is a view the user moves, as the
	 * center of a map: it is not set to what it holds, and not put back either, or the view would
	 * jump back at the next event of something else. A new value of the prop still moves it.
	 */
	readonly unreported?: true | undefined;
	/**
	 * When the user's value is kept after an event, not put back to the prop, as the widget is now: a
	 * Table that selects several rows, whose rows setting Selected would reduce to one. Read from the
	 * widget, not the props: of `MultiSelect` and `SelectionMode`, the one set last decides.
	 */
	readonly keptWhen?: ((widget: r.Rid) => boolean) | undefined;
	/**
	 * Put back once the change is over, not after the event: C gives another event of the same change
	 * right after it, whose handler may take the value. An editable ComboBox says OnChanged(-1), then
	 * OnTextChanged, for one key: putting Text back between them would replace the text, and the caret
	 * would go to its end.
	 */
	readonly deferred?: true | undefined;
}

/** The props whose function Raven calls as the widget is drawn: a new one needs the widget drawn again. */
const ASKED_WHILE_DRAWN: readonly string[] = ["OnPaint", "ItemColor", "CellColor"];

const numberText = (value: number): string => String(value);
const twoDigits = (value: number): string => String(value).padStart(2, "0");

const flagText = (value: number): string => (value ? "true" : "false");
/** A text is that text: "1.0" is not "1", which is what makes a number the same as another. */
const sameText = (held: string, wanted: string): boolean => held === wanted;
/**
 * The same number, exactly: a place on a map, where what the general tolerance lets pass is
 * pixels at a high zoom. (what OnChanged gives is what the widget reads back, to the last bit)
 */
const sameNumber = (held: string, wanted: string): boolean => held !== "" && wanted !== "" && Number(held) === Number(wanted);
/** A code of a color, in either case. */
const sameColor = (held: string, wanted: string): boolean => held.toLowerCase() === wanted.toLowerCase();

/**
 * The attributes of what the user changes directly, by tag: the value is held by the widget, so
 * an attribute must not be set to what it already holds. `src/test/core/coverage.test.ts` says why
 * the other attributes of these tags are not here.
 */
const CONTROLLED: Readonly<Record<string, readonly ControlledValue[]>> = {
	TextInput: [{ attribute: "Text", read: (widget) => r.Rtext_input_get_text(widget) ?? "", same: sameText }],
	TextEditor: [
		{ attribute: "Text", read: (widget) => r.Rtext_editor_get_text(widget) ?? "", same: sameText },
		{ attribute: "Zoom", read: (widget) => numberText(r.Rtext_editor_get_zoom(widget)), unreported: true },
		// (typed in the find bar, which says nothing of it)
		{ attribute: "Search", read: (widget) => r.Rtext_editor_get_search(widget) ?? "", same: sameText, unreported: true },
	],
	Checkbox: [{ attribute: "Checked", read: (widget) => flagText(r.Rcheckbox_is_checked(widget)) }],
	Slider: [{ attribute: "Value", read: (widget) => numberText(r.Rslider_get_value(widget)) }],
	SpinBox: [{ attribute: "Value", read: (widget) => numberText(r.Rspin_box_get_value(widget)) }],
	ComboBox: [
		{ attribute: "Selected", read: (widget) => numberText(r.Rcombo_box_get_selected(widget)) },
		// (what is typed in an editable combo box, which OnTextChanged gives)
		{ attribute: "Text", read: (widget) => r.Rcombo_box_get_text(widget) ?? "", same: sameText, deferred: true },
	],
	ListView: [{ attribute: "Selected", read: (widget) => numberText(r.Rlist_view_get_selected(widget)) }],
	TabView: [{ attribute: "ActiveTab", read: (widget) => numberText(r.Rtab_view_get_active(widget)) }],
	Expander: [{ attribute: "Expanded", read: (widget) => flagText(r.Rexpander_is_expanded(widget)) }],
	Island: [{ attribute: "Expanded", read: (widget) => flagText(r.Risland_is_expanded(widget)) }],
	Table: [
		{ attribute: "Selected", read: (widget) => numberText(r.Rtable_get_selected(widget)), keptWhen: (widget) => r.Rtable_get_selection_mode(widget) === r.R_TABLE_SELECTION_MULTIPLE },
		{ attribute: "SortColumn", read: (widget) => numberText(r.Rtable_get_sort_column(widget)) },
	],
	// (the Table of widgets/table.c: Selected is a row shown, as in a Table)
	TreeTable: [
		{ attribute: "Selected", read: (widget) => numberText(r.Rtable_get_selected(widget)), keptWhen: (widget) => r.Rtable_get_selection_mode(widget) === r.R_TABLE_SELECTION_MULTIPLE },
		{ attribute: "SortColumn", read: (widget) => numberText(r.Rtable_get_sort_column(widget)) },
	],
	// (each of these replaces the document and its history: one the user changed is not set again,
	// as what is read back is the document written again, not always the text it was given)
	RichTextEditor: [
		{ attribute: "Text", read: (widget) => r.Rrich_text_editor_get_markdown(widget) ?? "", same: sameText, unreported: true },
		{ attribute: "Markdown", read: (widget) => r.Rrich_text_editor_get_markdown(widget) ?? "", same: sameText, unreported: true },
		{ attribute: "Html", read: (widget) => r.Rrich_text_editor_get_html(widget) ?? "", same: sameText, unreported: true },
		{ attribute: "PlainText", read: (widget) => r.Rrich_text_editor_get_text(widget) ?? "", same: sameText, unreported: true },
	],
	// (the sound of the controls, of the player of the view, which no event says)
	VideoView: [
		{ attribute: "Volume", read: (widget) => numberText(r.Rmedia_player_get_volume(r.Rvideo_view_get_player(widget))), unreported: true },
		{ attribute: "Muted", read: (widget) => flagText(r.Rmedia_player_is_muted(r.Rvideo_view_get_player(widget))), unreported: true },
	],
	Rating: [{ attribute: "Value", read: (widget) => numberText(r.Rrating_get_value(widget)) }],
	Pagination: [{ attribute: "Page", read: (widget) => numberText(r.Rpagination_get_page(widget)) }],
	// (-1 without pages: nothing to compare, so a Page asked for is set, and C says if it is out of range)
	Carousel: [{ attribute: "Page", read: (widget) => (r.Rcarousel_get_page_count(widget) > 0 ? numberText(r.Rcarousel_get_page(widget)) : "") }],
	Chart: [{ attribute: "Selected", read: (widget) => numberText(r.Rchart_get_selected(widget)) }],
	// (the view is the user's, as that of a NodeGraph: OnChanged says where it went, and a click on a
	// marker must not take it back to the props)
	MapView: [
		{ attribute: "Latitude", read: (widget) => numberText(r.Rmap_view_get_center(widget)[0]), same: sameNumber, unreported: true },
		{ attribute: "Longitude", read: (widget) => numberText(r.Rmap_view_get_center(widget)[1]), same: sameNumber, unreported: true },
		{ attribute: "Zoom", read: (widget) => numberText(r.Rmap_view_get_zoom(widget)), same: sameNumber, unreported: true },
	],
	PdfView: [
		// (counted from 1, as the attribute is written; C counts from 0. Without a document, a page asked
		// for waits for one and C says 0 meanwhile: nothing to compare, so each change of Page is set)
		{ attribute: "Page", read: (widget) => (r.Rpdf_view_get_page_count(widget) > 0 ? numberText(r.Rpdf_view_get_page(widget) + 1) : "") },
		// (while a fit sizes the pages, the zoom is the fit's: setting Zoom also ends the fit, so it is set
		// even when the numbers are the same)
		{ attribute: "Zoom", read: (widget) => (r.Rpdf_view_get_fit(widget) === r.R_PDF_FIT_NONE ? numberText(r.Rpdf_view_get_zoom(widget)) : ""), unreported: true },
	],
	DatePicker: [
		{
			attribute: "Date",
			read: (widget) => {
				const [year, month, day] = r.Rdate_picker_get_date(widget);
				return `${year}-${twoDigits(month)}-${twoDigits(day)}`;
			},
		},
		{
			// (a range, "first/last", or none; a range the user chose says OnChanged, then OnSelection,
			// whose handler reads the user's range: put back after it)
			attribute: "Selection",
			read: (widget) => {
				const [chosen, startYear, startMonth, startDay, endYear, endMonth, endDay] = r.Rdate_picker_get_selection(widget);
				return chosen ? `${startYear}-${twoDigits(startMonth)}-${twoDigits(startDay)}/${endYear}-${twoDigits(endMonth)}-${twoDigits(endDay)}` : "";
			},
			same: sameText,
			deferred: true,
		},
	],
	TimePicker: [{
		attribute: "Time",
		read: (widget) => r.Rtime_picker_get_time(widget).map(twoDigits).join(":"),
		same: (held, wanted) => held === wanted || held === `${wanted}:00`,
	}],
	ColorPicker: [{ attribute: "Color", read: (widget) => r.Rcolor_picker_get_hex(widget) ?? "", same: sameColor }],
	MenuItem: [{ attribute: "Checked", read: (widget) => flagText(r.Rmenu_item_is_checked(widget)) }],
	DockArea: [{ attribute: "Layout", read: (widget) => r.Rdock_area_save_layout(widget) ?? "", same: sameText }],
	Timeline: [
		{ attribute: "Time", read: (widget) => numberText(r.Rtimeline_get_time(widget)) },
		{ attribute: "ViewStart", read: (widget) => numberText(r.Rtimeline_get_view(widget)[0]), unreported: true },
		{ attribute: "ViewEnd", read: (widget) => numberText(r.Rtimeline_get_view(widget)[1]), unreported: true },
	],
	NodeGraph: [
		{ attribute: "CenterX", read: (widget) => numberText(r.Rnode_graph_get_view(widget)[0]), unreported: true },
		{ attribute: "CenterY", read: (widget) => numberText(r.Rnode_graph_get_view(widget)[1]), unreported: true },
		{ attribute: "Zoom", read: (widget) => numberText(r.Rnode_graph_get_view(widget)[2]), unreported: true },
	],
	BlockEditor: [{ attribute: "Zoom", read: (widget) => numberText(r.Rblock_editor_get_view(widget)[2]), unreported: true }],
};

/** The attributes held by the widgets of a tag, for the test of what is covered. */
export const controlledAttributes = (tag: string): readonly string[] => (CONTROLLED[tag] ?? []).map(({ attribute }) => attribute);

/** Whether what `Items` holds, once parsed, are rows a TreeView can show. */
function isRows(value: unknown): value is readonly TreeItem[] {
	return Array.isArray(value) && value.every((row: TreeItem | null) => typeof row?.Text === "string" && isRows(row.Children ?? []));
}

/** The rows of the `Items` of a TreeView, from its text. Throws when they are not rows. */
function treeRows(text: string): readonly TreeItem[] {
	const items: unknown = text ? JSON.parse(text) : [];
	if (!isRows(items)) {
		RavenError.throw("raven-tsx: the Items of a TreeView should be a list of rows, each with a Text");
	}
	return items;
}

/** Fills a TreeView from its `Items`, as text. Its rows are made again: their handles change. Text that is not rows leaves them. */
function fillTree(tree: r.Rid, text: string): void {
	const items = treeRows(text);
	const add = (parent: r.Rid, items: readonly TreeItem[]): void => {
		for (const item of items) {
			const row = r.Rtree_view_add_item(tree, parent, item.Text);
			if (item.Expanded) {
				r.Rtree_item_set_expanded(row, r.R_TRUE);
			}
			add(row, item.Children ?? []);
		}
	};
	r.Rtree_view_clear_items(tree);
	add(r.R_INVALID_ID, items);
}

/** The styles of `FontStyle`, of the font of the theme. */
const FONT_STYLES: Readonly<Record<string, r.RFontStyle>> = { Regular: r.R_FONT_REGULAR, Bold: r.R_FONT_BOLD, Italic: r.R_FONT_ITALIC, BoldItalic: r.R_FONT_BOLD_ITALIC };

/** `TextDisabled` as the C API writes it: `TEXT_DISABLED`. */
const constantName = (name: string): string => name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();

/** The roles and metrics an override of a group is for, or undefined: only those can be taken back. */
export function overrideOf(name: string): { readonly role: r.RColorRole } | { readonly metric: r.RMetric } | undefined {
	const [group, key = ""] = name.split(".");
	if (group === "Color") {
		const role = r.RColorRole[`R_COLOR_${constantName(key)}` as keyof typeof r.RColorRole];
		return role === undefined ? undefined : { role };
	}
	if (group === "Metric") {
		const metric = r.RMetric[`R_METRIC_${constantName(key)}` as keyof typeof r.RMetric];
		return metric === undefined ? undefined : { metric };
	}
	return undefined;
}

/** Gives a color or a metric back to what the theme says. */
function clearOverride(widget: r.Rid, name: string): void {
	const override = overrideOf(name);
	if (override && "role" in override) {
		r.Rwidget_clear_color(widget, override.role);
	} else if (override) {
		r.Rwidget_clear_metric(widget, override.metric);
	} else {
		console.warn(`raven-tsx: ${name} cannot be taken back: leave the prop out instead`);
	}
}

/** The props XML does not take, by tag: they are set by calling Raven. */
const SET_BY_CALL: Readonly<Record<string, Readonly<Record<string, (widget: r.Rid, value: string) => void>>>> = {
	Image: { Texture: (widget, value) => r.Rimage_set_texture(widget, Number(value)) },
	Label: {
		FontStyle: (widget, value) => {
			const style = FONT_STYLES[value];
			if (style !== undefined) {
				r.Rlabel_set_font(widget, r.Rfont_get_variant(r.Rfont_get_default(), style));
			}
		},
	},
	TreeView: { Items: fillTree },
	// (in double precision: the attributes of Raven 0.3.0 read a float, 120.000001 as 120, which is
	// pixels at a high zoom. The other coordinate of the center stays)
	MapView: {
		Latitude: (widget, value) => setMapNumber("Latitude", value, (number) => r.Rmap_view_set_center(widget, number, r.Rmap_view_get_center(widget)[1])),
		Longitude: (widget, value) => setMapNumber("Longitude", value, (number) => r.Rmap_view_set_center(widget, r.Rmap_view_get_center(widget)[0], number)),
		Zoom: (widget, value) => setMapNumber("Zoom", value, (number) => r.Rmap_view_set_zoom(widget, number)),
	},
};

/** Gives a MapView a number of its view, or says it did not take one that is not a number. */
function setMapNumber(name: string, value: string, set: (number: number) => void): void {
	const number = Number(value);
	if (value.trim() === "" || !Number.isFinite(number)) {
		console.warn(`raven-tsx: <MapView> did not take ${name}="${value}"`);
		return;
	}
	set(number);
}

/**
 * Attributes Raven takes only once the widget has the children they name: the page of a
 * Carousel, which has no page before its children. They are set when the children are placed,
 * and again when children come, as long as the widget does not hold them.
 */
const AFTER_CHILDREN: Readonly<Record<string, readonly string[]>> = {
	Carousel: ["Page"],
};

/**
 * What can be found wrong with props without Raven, by tag: it is checked while a framework
 * renders, so that its nearest error boundary takes it, as for any error of a render. (React gives
 * an error of its commit to a boundary above what it is placing: not to one placed with it)
 */
const CHECKED_AT_RENDER: Readonly<Record<string, Readonly<Record<string, (value: string) => void>>>> = {
	TreeView: { Items: (value) => void treeRows(value) },
};

/** What a tag does with its data props, which reach Raven by calling it, as they are. */
interface DataProps {
	readonly names: readonly string[];
	/** Throws when the data cannot be shown. Comes before anything changes. */
	readonly check: (data: ResolvedProps["data"]) => void;
	/** Gives the widget what changed. */
	readonly apply: (widget: r.Rid, previous: ResolvedProps["data"], next: ResolvedProps["data"]) => void;
	/** After an event, puts back what the props say if a handler refused the change. */
	readonly restore: (widget: r.Rid, data: ResolvedProps["data"]) => void;
}

const DATA_PROPS: Readonly<Record<string, DataProps>> = {
	Plot: { names: ["Series", "DragLines"], check: checkPlotData, apply: applyPlotData, restore: restorePlotData },
};

/** The prop that holds the elements XML takes inside a widget. It is part of how the widget is made. */
const MARKUP = "Markup";

/** Whether a tag stands outside what holds it: a `Menu` paints as a panel unless a `MenuBar` or a `Menu` holds it. */
const floatsIn = (parent: string, child: string): boolean => child === "Menu" && parent !== "MenuBar" && parent !== "Menu";

/** Whether two values of an attribute are the same. A Slider holds a float: its value comes back rounded. */
function sameValue(held: string, wanted: string): boolean {
	if (held === wanted) {
		return true;
	}
	const a = Number(held);
	const b = Number(wanted);
	return held !== "" && wanted !== "" && !Number.isNaN(a) && !Number.isNaN(b) && Math.abs(a - b) < 1e-5;
}

/**
 * A widget under a framework, and what a `ref` receives. Raven's handle is here with what the
 * renderer must remember: the tree, because Raven has no way to ask where a child is, and
 * the last props.
 */
export class WidgetInstance implements HostNode {
	private readonly children: HostNode[] = [];
	private parent: WidgetInstance | null = null;
	/** Told of a new handle when what holds it is not a parent: the island of a window. */
	private holder: ((widget: r.Rid) => void) | null = null;
	private resolved: ResolvedProps = { attributes: new Map(), handlers: new Map(), data: new Map() };
	/** How many children the widget had when it was made: those of its markup come first. */
	private madeChildren = 0;
	private state: NodeState;
	/** Whether the tree it is the top of is shown: a window that closes says no before its windows close. */
	private shown = true;
	/** What waits for it to be placed, at the end of the batch that placed it: a ref of a framework. */
	private readonly placedWaiting: ((instance: WidgetInstance) => void)[] = [];
	/** Made, and not placed yet: what waits for it to be placed waits for the end of the batch. */
	private placing = false;
	/** Its handlers were forgotten (`forgetTree`): placed again alive, it gets them back. */
	private forgotten = false;
	/**
	 * Whether the widget took the Selected of its props, in a Table that selects several rows: one
	 * given before its rows was refused, and is given again when they come; once taken, the rows the
	 * user selects are theirs.
	 */
	private selectionTaken = false;
	/** Counts the passes that close or open the windows in it: a newer one ends the one under way. */
	private windowsPass = 0;

	private constructor(
		private id: r.Rid,
		readonly tag: string,
		/** The props of a node a framework rendered, until Raven makes it. */
		private pending: ResolvedProps | null = null,
	) {
		this.state = pending ? "pending" : "live";
	}

	/** A new widget of a tag, as a framework renders it: Raven makes it once it is placed, at `materialize`. */
	static create<Child>(tag: string, props: RavenProps<Child>): WidgetInstance {
		return new WidgetInstance(r.R_INVALID_ID, tag, WidgetInstance.resolveChecked(tag, props));
	}

	/** The props of a tag, checked for what can be found wrong with them without Raven. */
	private static resolveChecked<Child>(tag: string, props: RavenProps<Child>): ResolvedProps {
		const resolved = resolveProps(props, DATA_PROPS[tag]?.names);
		DATA_PROPS[tag]?.check(resolved.data);
		for (const [name, check] of Object.entries(CHECKED_AT_RENDER[tag] ?? {})) {
			const value = resolved.attributes.get(name);
			if (value !== undefined) {
				check(value);
			}
		}
		return resolved;
	}

	/**
	 * Makes the widget, with its props but those that need a parent, then its children, in their
	 * order: those of its markup come first. If any of it fails, what was made is deleted.
	 */
	materialize(): void {
		const resolved = this.pending;
		if (this.state !== "pending" || !resolved) {
			return;
		}
		this.id = WidgetInstance.make(this.tag, resolved.attributes.get(MARKUP));
		this.madeChildren = r.Rwidget_get_child_count(this.id);
		this.state = "live";
		this.pending = null;
		this.placing = true;
		this.forgotten = false;
		try {
			this.applyAll(resolved);
			for (const child of [...this.children]) {
				// (user code run for an earlier one may have deleted this one: the others are not made)
				if (this.state !== "live") {
					break;
				}
				// (or taken it away)
				if (!this.children.includes(child)) {
					continue;
				}
				child.materialize();
				// (making it ran user code, which may have taken it away from here, or deleted this: its
				// windows are not this one's to open then)
				if (this.state !== "live" || !this.children.includes(child)) {
					continue;
				}
				child.rememberTree();
				child.openWindows();
				// (opening its windows ran user code too)
				if (this.state !== "live" || !this.children.includes(child)) {
					continue;
				}
				// (an adopted widget Raven moves here from where it is shown; one its element destroyed is left out)
				const widget = child.nativeWidget;
				if (this.holds(child) && widget !== null && r.Rwidget_is_valid(widget)) {
					r.Rwidget_insert_child(this.id, widget, this.placeAmongPlaced(child));
				}
			}
			if (this.state === "live") {
				this.applyAfterChildren();
			}
		} catch (error) {
			// (the framework keeps it, and takes it away with the rest of the tree that failed)
			this.forgetTree();
			this.dispose();
			throw error;
		}
		if (this.state === "live") {
			placedInThisBatch.push(this);
		}
	}

	/**
	 * Where a child goes among the widgets Raven holds here: just before the first one that comes
	 * after it, or at the end. Only those placed count: user code run while a sibling is made may
	 * place a child while that sibling waits. (and those of its markup come first)
	 */
	private placeAmongPlaced(child: HostNode): number {
		const count = r.Rwidget_get_child_count(this.id);
		const after = new Set(
			this.children
				.slice(this.children.indexOf(child) + 1)
				.filter((other) => this.holds(other))
				.map((other) => other.nativeWidget),
		);
		for (let index = 0; index < count; index++) {
			if (after.has(r.Rwidget_get_child(this.id, index))) {
				return index;
			}
		}
		return count;
	}

	/** An instance for a widget the framework does not own: the top of a root. */
	static forContainer(id: r.Rid): WidgetInstance {
		return new WidgetInstance(id, "");
	}

	/**
	 * A widget Raven made, a child of a registered tag in XML: an adapter places it where it is
	 * rendered, and sets nothing on it. Taken out of the tree, it is only let go, alive: the
	 * component may show it again, or move it into another box. Its element destroys it.
	 */
	static adopt(id: r.Rid): WidgetInstance {
		// (it stays where it is shown: the framework may drop the render that made this, and Raven moves a
		// widget it adds from the parent it had)
		return new WidgetInstance(id, ADOPTED_TAG);
	}

	/** Makes the widget of a tag in Raven. */
	private static make(tag: string, markup = ""): r.Rid {
		const id = r.Rwidget_create_from_xml(`<${tag}>${markup}</${tag}>`);
		if (id === r.R_INVALID_ID) {
			RavenError.fromLibrary(`Raven cannot make <${tag}>`);
		}
		return id;
	}

	/**
	 * Raven's handle of the widget, for the functions of the `raven` export: `R_INVALID_ID` until
	 * it is placed (a ref and an effect come after). Read it when you need it and do not keep
	 * it: it changes if the widget has to be made again.
	 */
	get widget(): r.Rid {
		return this.id;
	}

	/** Gives the widget the keyboard. */
	focus(): void {
		r.Rwidget_focus(this.id);
	}

	get nativeWidget(): r.Rid {
		return this.id;
	}

	get placed(): boolean {
		return this.state === "live";
	}

	/**
	 * Opens a `<Menu>` that stands by itself as a popup, at a position of its window. A right click
	 * gives that position: `OnContext` of a TreeView or a TileView, in the window.
	 */
	open(x: number, y: number): void {
		let holder = this.parent;
		while (holder && holder.id === r.R_INVALID_ID) {
			holder = holder.parent;
		}
		const window = holder ? r.Rwidget_get_window(holder.id) : r.R_INVALID_ID;
		if (this.tag !== "Menu" || window === r.R_INVALID_ID) {
			RavenError.throw(`raven-tsx: only a <Menu> in a window opens, and this is a <${this.tag}>`);
		}
		r.Rmenu_open(this.id, window, x, y);
	}

	setParent(parent: WidgetInstance | null): void {
		this.parent = parent;
	}

	/**
	 * Whether it is in a tree that is shown: its parents lead to the top of a root (or to the
	 * content of a window), or to an island a window holds. One a framework took out, alive, is not:
	 * the windows in it stay closed until it is placed again.
	 */
	get attached(): boolean {
		let top: WidgetInstance = this;
		while (top.parent) {
			top = top.parent;
		}
		return top.shown && (top.tag === "" || top.holder !== null);
	}

	/** Whether a node is one of its children. */
	has(child: HostNode): boolean {
		return this.children.includes(child);
	}

	/** Says whether the tree it is the top of is shown: the content of a window that closes is not. */
	setShown(shown: boolean): void {
		this.shown = shown;
	}

	/**
	 * Gives it to a function once Raven has it, placed: now if it is, or at the end of the batch
	 * that places it (`finishPlacing`), as React gives a ref after its commit.
	 */
	whenPlaced(run: (instance: WidgetInstance) => void): void {
		if (this.state === "gone") {
			return;
		}
		// (one being made, or made in a batch not over, is not placed yet: it waits for `finishPlacing`)
		if (this.state === "live" && !this.placing) {
			// (a parent deleted with it leaves it live here, with no widget: it gets nothing)
			if (r.Rwidget_is_valid(this.id)) {
				run(this);
			}
			return;
		}
		this.placedWaiting.push(run);
	}

	/** Runs what waited for it to be placed: see `whenPlaced`. */
	runPlaced(): void {
		this.placing = false;
		const waiting = this.placedWaiting.splice(0);
		if (this.state !== "live") {
			return;
		}
		const failures: unknown[] = [];
		for (const run of waiting) {
			// (one of them may have deleted it, or a parent with it: the others get nothing)
			if (this.state !== "live" || !r.Rwidget_is_valid(this.id)) {
				break;
			}
			attempt(failures, () => run(this));
		}
		throwFirst(failures);
	}

	/** Says who to tell of a new handle, when what holds this widget is not a parent. */
	setHolder(holder: ((widget: r.Rid) => void) | null): void {
		this.holder = holder;
	}

	/** Whether a child is one of the widgets of this one: a window or a menu in the tree is not. */
	private holds(child: HostNode): boolean {
		return child.nativeWidget !== null && !floatsIn(this.tag, child.tag);
	}

	/** Whether an attribute is about the place of the widget in its parent: `Slot.Padding`. */
	private static belongsToParent(name: string): boolean {
		return name.startsWith("Slot.");
	}

	/**
	 * A list of items is emptied when it gets new ones, with the row it had selected: `Selected`,
	 * which did not change, comes back. This is also for a `Selected` that comes before `Items`.
	 */
	private restoreSelected(): void {
		const selected = this.resolved.attributes.get("Selected");
		if (selected !== undefined && this.resolved.attributes.has("Items") && CONTROLLED[this.tag]) {
			this.setAttribute("Selected", selected);
		}
	}

	/** Sets one attribute. What the types let through and Raven refuses is said, not lost. */
	private setAttribute(name: string, value: string): void {
		if (name === virtualItemsOf(this.tag)?.count || name === MARKUP) {
			return;
		}
		if (value === CLEARED) {
			clearOverride(this.id, name);
			return;
		}
		const controlled = CONTROLLED[this.tag]?.find(({ attribute }) => attribute === name);
		if (controlled && (controlled.same ?? sameValue)(controlled.read(this.id), value)) {
			return;
		}
		eventScope.ignoringEvents(() => {
			const call = SET_BY_CALL[this.tag]?.[name];
			if (call) {
				call(this.id, value);
			} else if (!r.Rwidget_set_attribute(this.id, name, value)) {
				console.warn(`raven-tsx: <${this.tag}> did not take ${name}="${value}"`);
			}
		});
	}

	/**
	 * Gives a new widget all its props. That includes those of its place in a parent, which Raven
	 * only keeps until there is one: a DockArea places a child when it receives it, from `Slot.Dock`
	 * and the others, so they cannot wait until it has been added. `applyParentAttributes` then
	 * gives them again, which tells the parent, that already took its child, to look at them.
	 */
	private applyAll(next: ResolvedProps): void {
		const afterChildren = AFTER_CHILDREN[this.tag] ?? [];
		for (const [name, value] of next.attributes) {
			// (not before the children: the widget is made with none)
			if (!afterChildren.includes(name)) {
				this.setAttribute(name, value);
			}
		}
		this.applyData(new Map(), next);
		applyHandlers(this.tag, this.id, new Map(), next.handlers);
		this.applyVirtualItems(null, next);
		this.resolved = next;
		this.restoreSelected();
		this.watchControlled();
	}

	/** Gives the widget what changed in its data props. */
	private applyData(previous: ResolvedProps["data"], next: ResolvedProps): void {
		const data = DATA_PROPS[this.tag];
		if (data) {
			eventScope.ignoringEvents(() => data.apply(this.id, previous, next.data));
		}
	}

	/** Gives a list its items when their number or their function changed, and shows them. */
	private applyVirtualItems(previous: ResolvedProps | null, next: ResolvedProps): void {
		const virtual = virtualItemsOf(this.tag);
		const handler = virtual ? next.handlers.get(virtual.prop) : undefined;
		if (!virtual || !handler) {
			return;
		}
		const count = next.attributes.get(virtual.count);
		const before = previous?.handlers.get(virtual.prop);
		if (before === handler && previous?.attributes.get(virtual.count) === count) {
			return;
		}
		setVirtualItems(this.tag, this.id, Number(count ?? 0), handler);
		if (before) {
			r.Rwidget_invalidate(this.id);
		}
		// (a Selected given before the rows existed was refused: it comes back with them. Not over the
		// rows a user selected in a Table of several, once it took the Selected asked for)
		const selected = next.attributes.get("Selected");
		const control = CONTROLLED[this.tag]?.find(({ attribute }) => attribute === "Selected");
		if (selected === undefined || !control) {
			return;
		}
		const several = control.keptWhen?.(this.id) === true;
		if (previous?.attributes.get("Selected") !== selected) {
			this.selectionTaken = false;
		}
		if (!several || !this.selectionTaken) {
			this.setAttribute("Selected", selected);
			this.noteSelection(selected);
		}
	}

	/** Whether the widget holds the Selected of its props now, for `selectionTaken`. */
	private noteSelection(selected: string): void {
		const control = CONTROLLED[this.tag]?.find(({ attribute }) => attribute === "Selected");
		if (control) {
			this.selectionTaken = (control.same ?? sameValue)(control.read(this.id), selected);
		}
	}

	/** After an event, puts back what the props say if a handler refused the change. */
	private watchControlled(): void {
		const controlled = CONTROLLED[this.tag];
		const data = DATA_PROPS[this.tag];
		if (!controlled && !data) {
			return;
		}
		controlledSync.set(this.id, () => {
			// (with nothing to refuse the change, the user's value stays, as for `unreported`: other events of the widget come here too)
			if (data && this.resolved.handlers.has("OnChanged")) {
				eventScope.ignoringEvents(() => data.restore(this.id, this.resolved.data));
			}
			for (const { attribute, unreported, keptWhen, deferred } of controlled ?? []) {
				if (unreported || keptWhen?.(this.id)) {
					continue;
				}
				const putBack = (): void => {
					// (what the props say then: the next event of the change may have taken the value)
					const wanted = this.resolved.attributes.get(attribute);
					if (wanted !== undefined && this.state === "live" && r.Rwidget_is_valid(this.id)) {
						this.setAttribute(attribute, wanted);
					}
				};
				if (deferred) {
					// (the events of one change come from one call of C, which ends before the microtasks)
					queueMicrotask(putBack);
				} else {
					putBack();
				}
			}
		});
	}

	/** Sets the attributes that need a parent, once there is one. */
	applyParentAttributes(): void {
		// (a part that failed later in the commit deleted it: its children it held are still live, with no widget)
		if (this.state !== "live" || !r.Rwidget_is_valid(this.id)) {
			return;
		}
		for (const [name, value] of this.resolved.attributes) {
			if (WidgetInstance.belongsToParent(name)) {
				this.setAttribute(name, value);
			}
		}
	}

	/** Goes from the last props to new ones, setting only what changed. */
	update<Child>(props: RavenProps<Child>): void {
		// (a framework that gives props one by one, Solid, gives some before the node is placed: Raven gets them at `materialize`)
		if (this.state === "pending") {
			this.pending = WidgetInstance.resolveChecked(this.tag, props);
			return;
		}
		// (its window can be gone already: closed by the user, with no OnClose to ask first. An adopted widget has no props of the framework)
		if (this.state !== "live" || !r.Rwidget_is_valid(this.id) || this.tag === ADOPTED_TAG) {
			return;
		}
		const next = resolveProps(props, DATA_PROPS[this.tag]?.names);
		DATA_PROPS[this.tag]?.check(next.data);
		const previous = this.resolved;
		// Raven has no way to give an attribute its default back, and no way to read it:
		// a widget that loses an attribute is made again, from the attributes that are left.
		// (so is one whose markup changed, which only counts when it is made)
		if ([...previous.attributes.keys()].some((name) => !next.attributes.has(name)) || previous.attributes.get(MARKUP) !== next.attributes.get(MARKUP)) {
			this.remake(next);
			return;
		}
		for (const [name, value] of next.attributes) {
			if (previous.attributes.get(name) !== value) {
				this.setAttribute(name, value);
			}
		}
		this.applyData(previous.data, next);
		applyHandlers(this.tag, this.id, previous.handlers, next.handlers);
		this.applyVirtualItems(previous, next);
		// (what is asked for as the widget is drawn shows a new function at the next frame drawn: one now)
		if (ASKED_WHILE_DRAWN.some((name) => next.handlers.get(name) !== previous.handlers.get(name))) {
			r.Rwidget_invalidate(this.id);
		}
		this.resolved = next;
		if (previous.attributes.get("Items") !== next.attributes.get("Items")) {
			this.restoreSelected();
		}
		// (a new Selected, taken or refused: the rows that come later give it again if it was refused)
		const selected = next.attributes.get("Selected");
		if (selected !== undefined && previous.attributes.get("Selected") !== selected) {
			this.noteSelection(selected);
		}
	}

	/**
	 * Replaces the widget by a new one in the same place, with the same children: those the framework
	 * does not know of too, added by the application. What a new widget holds by itself stays with it.
	 * If the new one cannot take the props, the old one stays as it was, and the framework hears of it.
	 */
	private remake(next: ResolvedProps): void {
		const old = this.id;
		const previous = this.resolved;
		const parent = this.parent;
		const placed = parent?.holds(this) === true;
		const index = placed ? parent.nativeIndexOf(this, true) : -1;
		this.id = WidgetInstance.make(this.tag, next.attributes.get(MARKUP));
		const madeChildren = r.Rwidget_get_child_count(this.id);
		try {
			this.applyAll(next);
		} catch (error) {
			forgetHandlers(this.tag, this.id, true);
			r.Rwidget_destroy(this.id);
			this.id = old;
			this.resolved = previous;
			throw error;
		}
		forgetHandlers(this.tag, old, true);
		// What Raven made in the old widget: as many as in the new one, but for a markup that changed.
		const own = r.Rwidget_get_child_count(this.id) + this.madeChildren - madeChildren;
		this.madeChildren = madeChildren;
		const moving = Array.from({ length: Math.max(r.Rwidget_get_child_count(old) - own, 0) }, (_, position) => r.Rwidget_get_child(old, own + position));
		for (const child of moving) {
			r.Rwidget_remove_child(old, child);
			r.Rwidget_add_child(this.id, child);
		}
		if (placed) {
			r.Rwidget_remove_child(parent.id, old);
			r.Rwidget_insert_child(parent.id, this.id, index);
		}
		this.holder?.(this.id);
		if (r.Rwidget_is_valid(old)) {
			r.Rwidget_destroy(old);
		}
		this.applyParentAttributes();
		this.applyAfterChildren();
	}

	/** Sets the attributes that need the children of the widget, once it has them (`AFTER_CHILDREN`). */
	private applyAfterChildren(): void {
		for (const name of AFTER_CHILDREN[this.tag] ?? []) {
			const value = this.resolved.attributes.get(name);
			if (value !== undefined && r.Rwidget_get_child_count(this.id) > 0) {
				this.setAttribute(name, value);
			}
		}
	}

	/**
	 * Where a child goes among the widgets of this one. Those the framework knows are enough, unless
	 * the application added others: then it is just before the next child the framework knows.
	 * `attached` says whether Raven already has the child, so that it counts among what Raven holds.
	 */
	private nativeIndexOf(child: HostNode, attached: boolean): number {
		const held = this.children.filter((other) => this.holds(other));
		const index = held.indexOf(child);
		const count = r.Rwidget_get_child_count(this.id);
		if (count <= (attached ? held.length : held.length - 1)) {
			return index;
		}
		const positionOf = (widget: r.Rid | null): number => {
			for (let position = 0; position < count; position++) {
				if (r.Rwidget_get_child(this.id, position) === widget) {
					return position;
				}
			}
			return -1;
		};
		const here = positionOf(child.nativeWidget);
		if (here >= 0) {
			return here;
		}
		const next = positionOf(held[index + 1]?.nativeWidget ?? null);
		return next >= 0 ? next : count;
	}

	/** Makes sure a widget has a widget to go in: the top of a root of windows has none. */
	private checkHolds(child: HostNode): void {
		if (this.holds(child) && this.id === r.R_INVALID_ID) {
			RavenError.throw(`raven-tsx: <${child.tag}> must be inside a <Window>`);
		}
	}

	/**
	 * Adds a child while this new widget is rendered: to the tree here only. Raven gets it with
	 * this widget, at `materialize`, if they are placed. (An adopted child stays where it is
	 * shown until then)
	 */
	appendInitial(child: HostNode): void {
		if (this.state === "live") {
			this.append(child);
			return;
		}
		this.children.push(child);
		child.setParent(this);
	}

	/** Adds a child at the end, making it in Raven if it was only pending. A child already here moves to the end. */
	append(child: HostNode): void {
		if (this.state === "pending") {
			this.detach(child);
			this.appendInitial(child);
			return;
		}
		this.checkHolds(child);
		this.detach(child);
		this.children.push(child);
		child.setParent(this);
		this.make(child, () => {
			// (at its place, not at the end: making it ran user code, which may have added others after it)
			if (this.holds(child)) {
				r.Rwidget_insert_child(this.id, child.nativeWidget as r.Rid, this.placeAmongPlaced(child));
				this.applyAfterChildren();
			}
		});
	}

	/**
	 * Makes a child that is here in Raven, then places it there. The child is recorded first: if
	 * making it fails with something of it left in Raven (a window open whose function threw), what
	 * deletes this deletes it. One that Raven does not have after a failure is not kept.
	 */
	private make(child: HostNode, place: () => void): void {
		const failures: unknown[] = [];
		attempt(failures, () => child.materialize());
		// (one that failed and that Raven does not have is not kept. Nor one whose making ran user code
		// that deleted this: deleting this widget did not reach it, not placed yet)
		// (making it ran user code, which may have placed it elsewhere: that parent has it, as it is)
		if (!this.children.includes(child)) {
			throwFirst(failures);
			return;
		}
		if ((failures.length > 0 && !child.placed) || this.state !== "live") {
			const index = this.children.indexOf(child);
			if (index >= 0) {
				this.children.splice(index, 1);
			}
			child.setParent(null);
			// (what is left of it in JavaScript goes: its handlers, a window Raven destroyed)
			attempt(failures, () => {
				child.forgetTree();
				child.dispose();
			});
			throwFirst(failures);
			return;
		}
		// (making it ran user code, which may have taken it away from here)
		if (this.children.includes(child)) {
			child.rememberTree();
			place();
			// (in a tree that is not shown, its windows stay closed: they open when it is placed again)
			attempt(failures, () => (this.attached ? child.openWindows() : child.closeWindows()));
		}
		throwFirst(failures);
	}

	/** Puts a child before another one. A child already here moves. */
	insertBefore(child: HostNode, before: HostNode): void {
		const pending = this.state === "pending";
		if (!pending) {
			this.checkHolds(child);
		}
		this.detach(child);
		const index = this.children.indexOf(before);
		if (index < 0) {
			RavenError.throw(`raven-tsx: <${before.tag}> is not a child of <${this.tag}>`);
		}
		this.children.splice(index, 0, child);
		child.setParent(this);
		if (!pending) {
			this.make(child, () => {
				if (this.holds(child)) {
					r.Rwidget_insert_child(this.id, child.nativeWidget as r.Rid, this.placeAmongPlaced(child));
					this.applyAfterChildren();
				}
			});
		}
	}

	/** Takes a child out without deleting it. */
	private detach(child: HostNode): void {
		const index = this.children.indexOf(child);
		if (index >= 0) {
			this.children.splice(index, 1);
			const widget = child.nativeWidget;
			// (a node not placed yet has no widget, and neither has a child that was not placed with it)
			// (also while it is disposed: a cleanup run then may take one away, which must not go with it)
			if (r.Rwidget_is_valid(this.id) && this.holds(child) && widget !== null && r.Rwidget_is_valid(widget) && r.Rwidget_get_parent(widget) === this.id) {
				r.Rwidget_remove_child(this.id, widget);
			}
		}
	}

	release(child: HostNode): void {
		if (this.children.includes(child)) {
			this.detach(child);
			child.setParent(null);
		}
	}

	closeWindows(): void {
		// (all of them, also past one that throws)
		const failures: unknown[] = [];
		const pass = ++this.windowsPass;
		for (const child of [...this.children]) {
			// (a cleanup of one may have shown this tree again, opening its windows: this pass is over)
			if (this.windowsPass !== pass) {
				break;
			}
			// (or moved another away: it is no longer this one's to close)
			if (this.children.includes(child)) {
				attempt(failures, () => child.closeWindows());
			}
		}
		throwFirst(failures);
	}

	openWindows(): void {
		const failures: unknown[] = [];
		const pass = ++this.windowsPass;
		for (const child of [...this.children]) {
			// (and one that closes them again ends this one)
			if (this.windowsPass !== pass) {
				break;
			}
			if (this.children.includes(child)) {
				attempt(failures, () => child.openWindows());
			}
		}
		throwFirst(failures);
	}

	/** Takes every child out, alive, and gives them: a window that closes keeps what it holds. */
	releaseChildren(): HostNode[] {
		const children = [...this.children];
		for (const child of children) {
			this.release(child);
		}
		return children;
	}

	/** Removes a child and deletes it with everything under it. */
	remove(child: HostNode): void {
		child.forgetTree();
		// (the window may be gone already, closed by the user, with its widgets. An adopted widget
		// may be in another place already, where the component moved it)
		const widget = child.nativeWidget;
		if (this.holds(child) && widget !== null && r.Rwidget_is_valid(widget) && r.Rwidget_get_parent(widget) === this.id) {
			r.Rwidget_remove_child(this.id, widget);
		}
		const index = this.children.indexOf(child);
		if (index >= 0) {
			this.children.splice(index, 1);
		}
		child.setParent(null);
		child.dispose();
	}

	forgetTree(): void {
		this.forgotten = true;
		// (what it holds may be made, added to it while it waited)
		for (const child of this.children) {
			child.forgetTree();
		}
		// (a node Raven has not made has no handlers: it gets them at `materialize`)
		if (this.state === "live") {
			forgetHandlers(this.tag, this.id, false);
		}
	}

	rememberTree(): void {
		if (!this.forgotten) {
			return;
		}
		this.forgotten = false;
		for (const child of [...this.children]) {
			child.rememberTree();
		}
		// (an adopted widget has no handlers of the framework: those of its element are its own)
		if (this.state === "live" && this.tag !== ADOPTED_TAG && r.Rwidget_is_valid(this.id)) {
			applyHandlers(this.tag, this.id, new Map(), this.resolved.handlers);
			this.applyVirtualItems(null, this.resolved);
			this.watchControlled();
		}
	}

	/** Deletes what is in this tree without being a widget of it: deleting a widget does not reach those. */
	disposeDetached(): void {
		// (all of them, also past one whose cleanup throws)
		const failures: unknown[] = [];
		const parent = this.parent;
		for (const child of [...this.children]) {
			// (a cleanup of one may have placed this tree elsewhere: what is left is that place's now)
			if (this.parent !== parent) {
				break;
			}
			// (or taken another away: it is no longer this one's)
			if (!this.children.includes(child)) {
				continue;
			}
			if (!this.holds(child)) {
				attempt(failures, () => child.dispose());
			} else if (child instanceof WidgetInstance) {
				attempt(failures, () => child.disposeDetached());
			}
		}
		throwFirst(failures);
	}

	/**
	 * Takes the adopted widgets of this tree out of the widgets that hold them, before those are
	 * destroyed: they belong to the element of their registered tag, which may show them again.
	 * Those the component already moved elsewhere are left where they are.
	 */
	releaseAdopted(): void {
		for (const child of this.children) {
			if (child.tag === ADOPTED_TAG) {
				const widget = child.nativeWidget;
				if (widget !== null && r.Rwidget_is_valid(widget) && r.Rwidget_get_parent(widget) === this.id) {
					r.Rwidget_remove_child(this.id, widget);
				}
			} else if (child instanceof WidgetInstance) {
				child.releaseAdopted();
			}
		}
	}

	dispose(): void {
		if (this.tag === ADOPTED_TAG) {
			// (its parent let it go, unless it was already placed elsewhere: it belongs to the element of its registered tag)
			return;
		}
		const state = this.state;
		this.state = "gone";
		if (state !== "live") {
			// (what it holds may be made, added to it while it waited: deleting no widget deletes those)
			const failures: unknown[] = [];
			for (const child of [...this.children]) {
				// (a cleanup of one may have taken another away: it is no longer this one's)
				if (this.children.includes(child)) {
					attempt(failures, () => child.dispose());
				}
			}
			throwFirst(failures);
			return;
		}
		if (r.Rwidget_is_valid(this.id)) {
			this.releaseAdopted();
		}
		try {
			this.disposeDetached();
		} finally {
			// (also when a cleanup of what it held threw: it is gone, and nothing deletes it after)
			if (r.Rwidget_is_valid(this.id)) {
				r.Rwidget_destroy(this.id);
			}
		}
	}
}
