// html_renderer.ts

import {
    type DiagramDocument,
    DoStatement,
    type ElseIfBranch,
    GotoStatement,
    IfStatement,
    LabelStatement,
    type Statement,
    TargetRef,
    type LaneDecl,
    WaitStatement,
} from "./ast.js";
import type { ParseResult } from "./parser.js";

type BranchRenderContext = {
    branchIndentLevel: number;
};

/** Identifies the semantic routing behavior of a rendered edge. */
export type EdgeKind =
    | "flow"
    | "cross-lane-flow"
    | "goto"
    | "wait";

/** Identifies a vertical relationship applied during layout alignment. */
export type AlignmentKind =
    | "same-top"
    | "same-center-y"
    | "below";

/** Identifies the visual and semantic role of a rendered node. */
export type RenderNodeRole =
    | "label"
    | "action"
    | "condition"
    | "goto"
    | "wait"
    | "branch";

/** Associates an AST statement or structural marker with its HTML element. */
export type RenderNode = {
    /** Stable identifier assigned by the renderer. */
    id: string;

    /** Identifier of the containing lane. */
    laneId: string;

    /** Visual and semantic role of the node. */
    role: RenderNodeRole;

    /** HTML element used as the node's routing obstacle and anchor. */
    element: HTMLElement;

    /** Source statement when the node directly represents one. */
    statement?: Statement;
};

/** Describes one semantic edge before SVG routing. */
export type RenderEdge = {
    /** Stable renderer-generated edge identifier. */
    id: string;

    /** Routing and anchor behavior of the edge. */
    kind: EdgeKind;

    /** Source anchor element. */
    source: HTMLElement;

    /** Target anchor element. */
    target: HTMLElement;

    /** Optional label displayed beside the routed path. */
    text?: string;
};

/** Describes a deferred vertical alignment operation. */
export type AlignmentDependency = {
    /** Element moved to satisfy the dependency. */
    box: HTMLElement;

    /** Stable element used as the alignment reference. */
    anchor: HTMLElement;

    /** Required vertical relationship. */
    kind: AlignmentKind;
};

/** Describes the visible SVG scope decoration of one structured `if` block. */
export type RenderedIfScope = {
    /** Conditional statement represented by the scope. */
    statement: IfStatement;

    /** Lane containing the `if` header and join anchor. */
    laneId: string;

    /** Visible condition block that defines the top of the scope. */
    startElement: HTMLElement;

    /** Invisible continuation anchor that defines the bottom of the scope. */
    endElement: HTMLElement;
};

type PendingReferenceKind = "wait" | "goto";

type PendingReference = {
    kind: PendingReferenceKind;
    blockElement: HTMLElement;
    target: TargetRef;
    text?: string;
};

type FlowExit = {
    statement?: Statement;
    element?: HTMLElement;
    sourceLaneId: string;
};

type FlowInfo = {
    entries: Statement[];
    exits: FlowExit[];
};

/**
 * Stores the HTML, SVG, lookup tables, edges, and deferred layout operations
 * produced while rendering a document.
 */
export class RenderedDiagram {
    /** Rendered nodes indexed by renderer-generated identifier. */
    public readonly nodes = new Map<string, RenderNode>();

    /** Node elements indexed by renderer-generated identifier. */
    public readonly nodeElements = new Map<string, HTMLElement>();

    /** Elements representing source statements. */
    public readonly statementElements = new WeakMap<Statement, HTMLElement>();

    /** Invisible `end if` continuation anchors indexed by conditional statement. */
    public readonly ifEndMarkerElements = new WeakMap<IfStatement, HTMLElement>();

    /** Label elements indexed by canonical `laneId.labelId` reference. */
    public readonly labelElements = new Map<string, HTMLElement>();

    /** Lane elements indexed by lane identifier. */
    public readonly laneElements = new Map<string, HTMLElement>();

    /** Lane body elements indexed by lane identifier. */
    public readonly laneBodyElements = new Map<string, HTMLElement>();

    /** Layout elements in top-to-bottom order within each lane. */
    public readonly orderedElementsByLane = new Map<string, HTMLElement[]>();

    /** Semantic edges awaiting SVG routing. */
    public readonly edges: RenderEdge[] = [];

    /** Deferred vertical alignment dependencies. */
    public readonly alignments: AlignmentDependency[] = [];

    /** Label references resolved after all statements have been rendered. */
    public readonly pendingReferences: PendingReference[] = [];

    /** Layout elements in global DSL execution order. */
    public readonly orderedElementsByDocument: HTMLElement[] = [];

    /** Structured `if` scopes drawn later as SVG decorations. */
    public readonly ifScopes: RenderedIfScope[] = [];

    /**
     * Creates a rendered diagram container.
     *
     * @param rootElement - Root HTML element containing lanes and SVG overlay.
     * @param svgElement - SVG overlay used for routed arrows.
     */
    constructor(
        public readonly rootElement: HTMLElement,
        public readonly svgElement: SVGSVGElement,
    ) { }

    /**
     * Returns a rendered node element by identifier.
     *
     * @param id - Renderer-generated node identifier.
     * @returns Matching node element.
     * @throws Error if no node has the supplied identifier.
     */
    public getNode(id: string): HTMLElement {
        const element = this.nodeElements.get(id);

        if (!element) {
            throw new Error(`Unknown rendered node: ${id}`);
        }

        return element;
    }

    /**
     * Resolves a rendered label element.
     *
     * @param ref - Canonical label reference.
     * @returns Matching label element.
     * @throws Error if the label was not rendered.
     */
    public getLabel(ref: TargetRef): HTMLElement {
        const key = ref.toString();
        const element = this.labelElements.get(key);

        if (!element) {
            throw new Error(`Unknown rendered label: ${key}`);
        }

        return element;
    }

    /**
     * Returns the body element of a lane.
     *
     * @param laneId - Lane identifier.
     * @returns Matching lane body.
     * @throws Error if the lane was not rendered.
     */
    public getLaneBody(laneId: string): HTMLElement {
        const body = this.laneBodyElements.get(laneId);

        if (!body) {
            throw new Error(`Unknown rendered lane body: ${laneId}`);
        }

        return body;
    }

    /**
     * Returns the element representing an AST statement.
     *
     * @param statement - Statement whose element is required.
     * @returns Matching rendered element.
     * @throws Error if the statement has no rendered element.
     */
    public getStatementElement(statement: Statement): HTMLElement {
        const element = this.statementElements.get(statement);

        if (!element) {
            throw new Error(`No rendered element for statement kind: ${statement.kind}`);
        }

        return element;
    }

    /**
     * Returns the invisible continuation anchor of an `if` block.
     *
     * @param statement - Conditional statement whose join anchor is required.
     * @returns Rendered `end if` element.
     * @throws Error if the marker has not been rendered.
     */
    public getIfEndMarker(statement: IfStatement): HTMLElement {
        const element = this.ifEndMarkerElements.get(statement);

        if (!element) {
            throw new Error(`No end-if marker for if statement: ${statement.condition.text}`);
        }

        return element;
    }

    /**
     * Registers an element in both lane-local and global layout order.
     *
     * @param laneId - Identifier of the containing lane.
     * @param element - Layout element to register.
     */
    public addOrderedElement(laneId: string, element: HTMLElement): void {
        let elements = this.orderedElementsByLane.get(laneId);

        if (!elements) {
            elements = [];
            this.orderedElementsByLane.set(laneId, elements);
        }

        element.classList.add("diagram-layout-element");

        elements.push(element);
        this.orderedElementsByDocument.push(element);
    }
}

/** Converts a parsed workflow document into HTML nodes and semantic edges. */
export class HtmlDiagramRenderer {
    private nodeCounter = 0;
    private edgeCounter = 0;

    /**
     * Renders a successful parse result into a mount element.
     *
     * @param parseResult - Result to render.
     * @param mountElement - Element replaced with the rendered diagram.
     * @returns Rendered diagram and deferred routing information.
     * @throws Error if the parse result contains diagnostics.
     */
    public render(
        parseResult: ParseResult,
        mountElement: HTMLElement,
    ): RenderedDiagram {
        if (!parseResult.ok) {
            throw new Error(
                parseResult.diagnostics.map((x) => x.toString()).join("\n"),
            );
        }

        return this.renderDocument(parseResult.document, mountElement);
    }

    /**
     * Creates downward layout dependencies that preserve global DSL execution order.
     *
     * @param rendered - Rendered diagram being read or updated.
     */
    private createGlobalOrderAlignments(rendered: RenderedDiagram): void {
        const elements = rendered.orderedElementsByDocument;

        for (let i = 1; i < elements.length; i++) {
            const previous = elements[i - 1]!;
            const current = elements[i]!;

            // Re-registering the same element must not create a cycle.
            if (previous === current) {
                continue;
            }

            rendered.alignments.push({
                box: current,
                anchor: previous,
                kind: "below",
            });
        }
    }

    /**
     * Resolves the HTML element represented by a flow exit.
     *
     * @param rendered - Rendered diagram being read or updated.
     * @param exit - Control-flow exit to resolve.
     * @returns The HTML element used as the edge source.
     */
    private getFlowExitElement(
        rendered: RenderedDiagram,
        exit: FlowExit,
    ): HTMLElement {
        if (exit.element !== undefined) {
            return exit.element;
        }

        if (exit.statement !== undefined) {
            return rendered.getStatementElement(exit.statement);
        }

        throw new Error("FlowExit must have either statement or element.");
    }

    /**
     * Creates a same-lane or cross-lane flow edge from an exit to a statement.
     *
     * @param rendered - Rendered diagram being read or updated.
     * @param exit - Control-flow exit to resolve.
     * @param targetStatement - Statement that receives the new flow edge.
     */
    private createEdgeFromFlowExitToStatement(
        rendered: RenderedDiagram,
        exit: FlowExit,
        targetStatement: Statement,
    ): void {
        const source = this.getFlowExitElement(rendered, exit);
        const target = rendered.getStatementElement(targetStatement);

        const kind: EdgeKind =
            exit.sourceLaneId === targetStatement.laneId
                ? "flow"
                : "cross-lane-flow";

        this.createEdge(
            rendered,
            kind,
            source,
            target,
        );
    }

    /**
     * Determines whether a statement list contains an executable statement.
     *
     * @param statements - Statements to inspect, validate, render, or connect.
     * @returns Whether the list contains a statement other than a label.
     */
    private hasExecutableStatement(
        statements: Statement[],
    ): boolean {
        for (const statement of statements) {
            if (statement instanceof LabelStatement) {
                continue;
            }

            return true;
        }

        return false;
    }

    /**
     * Determines whether control can continue beyond a statement list.
     *
     * @param statements - Statements to inspect, validate, render, or connect.
     * @param flowInfo - Previously calculated entry and exit information.
     * @returns Whether control can continue after the statement list.
     */
    private statementListCanFallThrough(
        statements: Statement[],
        flowInfo: FlowInfo,
    ): boolean {
        if (flowInfo.exits.length > 0) {
            return true;
        }

        return !this.hasExecutableStatement(statements);
    }

    /**
     * Creates internal flow edges for an `if` statement and reports its external entry and exits.
     *
     * @param statement - Statement being processed.
     * @param rendered - Rendered diagram being read or updated.
     * @returns Entry and exit information for the complete conditional.
     */
    private createIfFlowEdges(
        statement: IfStatement,
        rendered: RenderedDiagram,
    ): FlowInfo {
        let canReachEndIf = false;

        // Create flow edges inside the first branch.
        const thenInfo = this.createStatementListFlowEdges(
            statement.thenStatements,
            rendered,
        );

        if (this.statementListCanFallThrough(statement.thenStatements, thenInfo)) {
            canReachEndIf = true;
        }

        // Create flow edges inside each else-if branch.
        for (const branch of statement.elseIfBranches) {
            const branchInfo = this.createStatementListFlowEdges(
                branch.statements,
                rendered,
            );

            if (this.statementListCanFallThrough(branch.statements, branchInfo)) {
                canReachEndIf = true;
            }
        }

        if (statement.elseStatements.length > 0) {
            // Create flow edges inside the explicit else branch.
            const elseInfo = this.createStatementListFlowEdges(
                statement.elseStatements,
                rendered,
            );

            if (this.statementListCanFallThrough(statement.elseStatements, elseInfo)) {
                canReachEndIf = true;
            }
        } else {
            /*
             * Without an explicit else branch, the all-false path reaches the
             * visible end-if join without a separate if-false edge.
             */
            canReachEndIf = true;
        }

        if (!canReachEndIf) {
            /*
             * When every branch jumps away, the end-if marker has no normal
             * continuation edge.
             */
            return {
                entries: [statement],
                exits: [],
            };
        }

        return {
            entries: [statement],
            exits: [
                {
                    element: rendered.getIfEndMarker(statement),
                    sourceLaneId: statement.laneId,
                },
            ],
        };
    }

    /**
     * Creates flow information and nested edges for one statement.
     *
     * @param statement - Statement being processed.
     * @param rendered - Rendered diagram being read or updated.
     * @returns Entry and exit information for the statement.
     */
    private createStatementFlowEdges(
        statement: Statement,
        rendered: RenderedDiagram,
    ): FlowInfo {
        if (statement instanceof LabelStatement) {
            /*
             * Labels are visible control-flow nodes. Normal execution enters
             * the pin and continues from it, while goto edges may also enter
             * the same element from its left-side anchor.
             */
            return {
                entries: [statement],
                exits: [
                    {
                        statement,
                        sourceLaneId: statement.laneId,
                    },
                ],
            };
        }

        if (statement instanceof GotoStatement) {
            /*
             * The goto edge itself is created by resolvePendingReferences().
             * A goto does not continue to the next normal statement.
             */
            return {
                entries: [statement],
                exits: [],
            };
        }

        if (statement instanceof IfStatement) {
            return this.createIfFlowEdges(statement, rendered);
        }

        return {
            entries: [statement],
            exits: [
                {
                    statement,
                    sourceLaneId: statement.laneId,
                },
            ],
        };
    }

    /**
     * Creates sequential flow edges for an ordered statement list.
     *
     * @param statements - Statements to inspect, validate, render, or connect.
     * @param rendered - Rendered diagram being read or updated.
     * @returns Entry and exit information for the statement list.
     */
    private createStatementListFlowEdges(
        statements: Statement[],
        rendered: RenderedDiagram,
    ): FlowInfo {
        let entries: Statement[] = [];
        let previousExits: FlowExit[] = [];

        for (const statement of statements) {
            const current = this.createStatementFlowEdges(statement, rendered);

            if (current.entries.length === 0) {
                continue;
            }

            if (entries.length === 0) {
                entries = current.entries;
            }

            for (const previousExit of previousExits) {
                for (const entry of current.entries) {
                    this.createEdgeFromFlowExitToStatement(
                        rendered,
                        previousExit,
                        entry,
                    );
                }
            }

            previousExits = current.exits;
        }

        return {
            entries,
            exits: previousExits,
        };
    }

    /**
     * Creates all normal control-flow edges for a document.
     *
     * @param document - Parsed diagram document being processed.
     * @param rendered - Rendered diagram being read or updated.
     */
    private createControlFlowEdges(
        document: DiagramDocument,
        rendered: RenderedDiagram,
    ): void {
        this.createStatementListFlowEdges(document.statements, rendered);
    }

    /**
     * Renders a validated AST document.
     *
     * @param document - Diagram document to render.
     * @param mountElement - Element replaced with the rendered diagram.
     * @returns Rendered HTML structure, semantic edges, and layout dependencies.
     */
    public renderDocument(
        document: DiagramDocument,
        mountElement: HTMLElement,
    ): RenderedDiagram {
        this.nodeCounter = 0;
        this.edgeCounter = 0;

        mountElement.innerHTML = "";

        const root = this.createDiv("diagram-root");
        const svg = this.createSvgLayer();
        const lanes = this.createDiv("diagram-lanes");

        root.appendChild(svg);
        root.appendChild(lanes);

        const rendered = new RenderedDiagram(root, svg);

        mountElement.appendChild(root);

        // Pass 1: Create all lanes.
        for (const laneDeclaration of document.lanes) {
            const laneElement = this.renderLane(laneDeclaration, rendered);
            lanes.appendChild(laneElement);
        }

        // Pass 2: Render statements in global DSL order.
        for (const statement of document.statements) {
            this.renderStatement(
                statement,
                rendered,
                { branchIndentLevel: 0 },
            );
        }

        // Pass 3: Resolve label references used by goto and wait.
        this.resolvePendingReferences(rendered);

        // Pass 4: Record global-order alignment dependencies.
        this.createGlobalOrderAlignments(rendered);

        // Pass 5: Create semantic edges for the SVG router.
        this.createControlFlowEdges(document, rendered);

        return rendered;
    }

    /**
     * Renders one lane and registers its lane and body elements.
     *
     * @param laneDeclaration - Lane declaration to render.
     * @param rendered - Rendered diagram being read or updated.
     * @returns The rendered lane element.
     */
    private renderLane(
        laneDeclaration: LaneDecl,
        rendered: RenderedDiagram,
    ): HTMLElement {
        const laneElement = this.createDiv("diagram-lane");
        const title = this.createDiv("diagram-lane-title");
        const body = this.createDiv("diagram-lane-body");

        title.textContent = laneDeclaration.title;

        laneElement.appendChild(title);
        laneElement.appendChild(body);

        rendered.laneElements.set(laneDeclaration.id, laneElement);
        rendered.laneBodyElements.set(laneDeclaration.id, body);
        rendered.orderedElementsByLane.set(laneDeclaration.id, []);

        return laneElement;
    }

    /**
     * Dispatches a statement to its concrete HTML renderer.
     *
     * @param statement - Statement being processed.
     * @param rendered - Rendered diagram being read or updated.
     * @param context - Current rendering or routing context.
     * @returns The statement element, or `undefined` when no element is produced.
     */
    private renderStatement(
        statement: Statement,
        rendered: RenderedDiagram,
        context: BranchRenderContext,
    ): HTMLElement | undefined {
        if (statement instanceof LabelStatement) {
            return this.renderLabel(statement, rendered, context);
        }

        if (statement instanceof DoStatement) {
            return this.renderDo(statement, rendered, context);
        }

        if (statement instanceof GotoStatement) {
            return this.renderGoto(statement, rendered, context);
        }

        if (statement instanceof WaitStatement) {
            return this.renderWait(statement, rendered, context);
        }

        if (statement instanceof IfStatement) {
            return this.renderIf(statement, rendered, context);
        }

        throw new Error(`Unsupported statement kind: ${statement.kind}`);
    }

    /**
     * Renders and registers a label anchor.
     *
     * @param statement - Statement being processed.
     * @param rendered - Rendered diagram being read or updated.
     * @param context - Current rendering or routing context.
     * @returns The rendered label anchor element.
     */
    private renderLabel(
        statement: LabelStatement,
        rendered: RenderedDiagram,
        context: BranchRenderContext,
    ): HTMLElement {
        const parent = rendered.getLaneBody(statement.laneId);
        const element = this.createDiv("diagram-label-anchor");

        element.textContent = "📌";
        element.title = `label ${statement.id}`;
        element.dataset.labelId = statement.id;
        element.setAttribute("role", "img");
        element.setAttribute("aria-label", `label ${statement.id}`);
        element.style.position = "relative";

        this.applyBranchIndent(element, context);

        const nodeId = this.nextNodeId(statement.laneId, "label");

        this.registerNode(
            rendered,
            nodeId,
            statement.laneId,
            "label",
            element,
            statement,
            true,
        );

        const labelKey = `${statement.laneId}.${statement.id}`;
        rendered.labelElements.set(labelKey, element);

        parent.appendChild(element);

        return element;
    }

    /**
     * Renders and registers an action statement.
     *
     * @param statement - Statement being processed.
     * @param rendered - Rendered diagram being read or updated.
     * @param context - Current rendering or routing context.
     * @returns The rendered action block.
     */
    private renderDo(
        statement: DoStatement,
        rendered: RenderedDiagram,
        context: BranchRenderContext,
    ): HTMLElement {
        const parent = rendered.getLaneBody(statement.laneId);
        const element = this.createBlock("diagram-block diagram-action-block");

        element.textContent = statement.text;

        this.applyBranchIndent(element, context);

        const nodeId = this.nextNodeId(statement.laneId, "do");

        this.registerNode(
            rendered,
            nodeId,
            statement.laneId,
            "action",
            element,
            statement,
            true,
        );

        parent.appendChild(element);

        return element;
    }

    /**
     * Renders a `goto` block and defers resolution of its label target.
     *
     * @param statement - Statement being processed.
     * @param rendered - Rendered diagram being read or updated.
     * @param context - Current rendering or routing context.
     * @returns The rendered `goto` block.
     */
    private renderGoto(
        statement: GotoStatement,
        rendered: RenderedDiagram,
        context: BranchRenderContext,
    ): HTMLElement {
        const parent = rendered.getLaneBody(statement.laneId);
        const element = this.createBlock("diagram-block diagram-goto-block");

        element.textContent = "⤴️";
        element.title = `goto ${statement.labelId}`;
        element.dataset.gotoTarget = statement.labelId;
        element.setAttribute("role", "img");
        element.setAttribute("aria-label", `goto ${statement.labelId}`);

        this.applyBranchIndent(element, context);

        const nodeId = this.nextNodeId(statement.laneId, "goto");

        this.registerNode(
            rendered,
            nodeId,
            statement.laneId,
            "goto",
            element,
            statement,
            true,
        );

        parent.appendChild(element);

        rendered.pendingReferences.push({
            kind: "goto",
            blockElement: element,
            target: new TargetRef(statement.laneId, statement.labelId),
        });

        return element;
    }

    /**
     * Renders a `wait` block and defers resolution of its target label.
     *
     * @param statement - Statement being processed.
     * @param rendered - Rendered diagram being read or updated.
     * @param context - Current rendering or routing context.
     * @returns The rendered `wait` block.
     */
    private renderWait(
        statement: WaitStatement,
        rendered: RenderedDiagram,
        context: BranchRenderContext,
    ): HTMLElement {
        const parent = rendered.getLaneBody(statement.laneId);
        const element = this.createBlock("diagram-block diagram-wait-block");

        element.textContent = `wait ${statement.target.toString()}`;

        this.applyBranchIndent(element, context);

        const nodeId = this.nextNodeId(statement.laneId, "wait");

        this.registerNode(
            rendered,
            nodeId,
            statement.laneId,
            "wait",
            element,
            statement,
            true,
        );

        parent.appendChild(element);

        rendered.pendingReferences.push({
            kind: "wait",
            blockElement: element,
            target: statement.target,
            text: "done",
        });

        return element;
    }

    /**
     * Renders the invisible `end if` join row used for layout and flow anchoring.
     *
     * @param laneId - Identifier of the relevant lane.
     * @param rendered - Rendered diagram being read or updated.
     * @param context - Current rendering or routing context.
     * @returns The block element inside the rendered `end if` row.
     */
    private renderBranchEndRow(
        laneId: string,
        rendered: RenderedDiagram,
        context: BranchRenderContext,
    ): HTMLElement {
        const parent = rendered.getLaneBody(laneId);
        const row = this.createDiv("diagram-if-branch-row diagram-if-end-row");
        const block = this.createBlock(
            "diagram-block diagram-if-end-anchor diagram-invisible-anchor",
        );

        row.style.position = "relative";
        this.applyBranchIndent(row, context);

        block.textContent = "end if";
        block.setAttribute("aria-hidden", "true");

        row.appendChild(block);
        parent.appendChild(row);

        const nodeId = this.nextNodeId(laneId, "endif");

        this.registerNode(
            rendered,
            nodeId,
            laneId,
            "branch",
            block,
            undefined,
            false,
        );

        rendered.addOrderedElement(laneId, row);

        return block;
    }

    /**
     * Renders a structured conditional block and all of its branches.
     *
     * @param statement - Statement being processed.
     * @param rendered - Rendered diagram being read or updated.
     * @param context - Current rendering or routing context.
     * @returns The block element representing the first condition row.
     */
    private renderIf(
        statement: IfStatement,
        rendered: RenderedDiagram,
        context: BranchRenderContext,
    ): HTMLElement {
        const conditionBlocks: HTMLElement[] = [];

        const ifBlock = this.renderBranchConditionRow(
            statement.laneId,
            `if ${statement.condition.text}`,
            rendered,
            statement,
            context,
        );

        conditionBlocks.push(ifBlock);

        this.renderBranchStatements(
            statement.thenStatements,
            rendered,
            {
                branchIndentLevel: context.branchIndentLevel + 1,
            },
        );

        for (const branch of statement.elseIfBranches) {
            const elseIfBlock = this.renderElseIfBranch(
                branch,
                statement.laneId,
                rendered,
                context,
            );

            conditionBlocks.push(elseIfBlock);
        }

        if (statement.elseStatements.length > 0) {
            this.renderBranchElseRow(
                statement.laneId,
                rendered,
                context,
            );

            this.renderBranchStatements(
                statement.elseStatements,
                rendered,
                {
                    branchIndentLevel: context.branchIndentLevel + 1,
                },
            );
        }

        const endIfBlock = this.renderBranchEndRow(
            statement.laneId,
            rendered,
            context,
        );

        rendered.ifEndMarkerElements.set(statement, endIfBlock);
        rendered.ifScopes.push({
            statement,
            laneId: statement.laneId,
            startElement: ifBlock,
            endElement: endIfBlock,
        });

        this.normalizeElementWidths(conditionBlocks);

        return ifBlock;
    }

    /**
     * Returns the horizontal indentation applied per nested branch level.
     *
     * @returns The indentation width in CSS pixels.
     */
    private getBranchIndentPx(): number {
        return 48;
    }

    /**
     * Sets a collection of branch headers to the width of the widest header.
     *
     * @param elements - Elements to normalize or inspect.
     */
    private normalizeElementWidths(elements: HTMLElement[]): void {
        if (elements.length <= 1) {
            return;
        }

        let maxWidth = 0;

        for (const element of elements) {
            const rect = element.getBoundingClientRect();
            maxWidth = Math.max(maxWidth, rect.width);
        }

        if (maxWidth <= 0) {
            return;
        }

        for (const element of elements) {
            element.style.width = `${maxWidth}px`;
            element.style.boxSizing = "border-box";
        }
    }

    /**
     * Applies branch indentation to a rendered layout element.
     *
     * @param element - HTML element to inspect or modify.
     * @param context - Current rendering or routing context.
     */
    private applyBranchIndent(
        element: HTMLElement,
        context: BranchRenderContext,
    ): void {
        const level = context.branchIndentLevel;

        if (level <= 0) {
            return;
        }

        const indentPx = this.getBranchIndentPx() * level;

        element.classList.add("diagram-branch-indented");
        element.style.marginLeft = `${indentPx}px`;
    }

    /**
     * Renders a full-width `if` or `else if` condition row.
     *
     * @param laneId - Identifier of the relevant lane.
     * @param text - Text to display, parse, or sanitize.
     * @param rendered - Rendered diagram being read or updated.
     * @param statement - Statement being processed.
     * @param context - Current rendering or routing context.
     * @returns The condition block inside the rendered row.
     */
    private renderBranchConditionRow(
        laneId: string,
        text: string,
        rendered: RenderedDiagram,
        statement: Statement | undefined,
        context: BranchRenderContext,
    ): HTMLElement {
        const parent = rendered.getLaneBody(laneId);
        const row = this.createDiv("diagram-if-branch-row");
        const block = this.createBlock(
            "diagram-block diagram-condition-block diagram-if-branch-condition",
        );

        row.style.position = "relative";
        this.applyBranchIndent(row, context);

        block.textContent = text;
        block.classList.add("diagram-if-branch-header");

        row.appendChild(block);
        parent.appendChild(row);

        const nodeId = this.nextNodeId(laneId, "branch");

        this.registerNode(
            rendered,
            nodeId,
            laneId,
            statement ? "condition" : "branch",
            block,
            statement,
            false,
        );

        rendered.addOrderedElement(laneId, row);

        return block;
    }

    /**
     * Renders an `else` branch header row.
     *
     * @param laneId - Identifier of the relevant lane.
     * @param rendered - Rendered diagram being read or updated.
     * @param context - Current rendering or routing context.
     * @returns The rendered `else` header element.
     */
    private renderBranchElseRow(
        laneId: string,
        rendered: RenderedDiagram,
        context: BranchRenderContext,
    ): HTMLElement {
        const parent = rendered.getLaneBody(laneId);
        const row = this.createDiv("diagram-if-branch-row");
        const block = this.createDiv("diagram-if-else-header");

        row.style.position = "relative";
        this.applyBranchIndent(row, context);

        block.textContent = "else";
        block.classList.add("diagram-if-branch-header");

        row.appendChild(block);
        parent.appendChild(row);

        const nodeId = this.nextNodeId(laneId, "branch");

        this.registerNode(
            rendered,
            nodeId,
            laneId,
            "branch",
            block,
            undefined,
            false,
        );

        return block;
    }

    /**
     * Renders an `else if` header and its nested statements.
     *
     * @param branch - Conditional branch being rendered.
     * @param parentLaneId - Identifier of the lane containing the branch.
     * @param rendered - Rendered diagram being read or updated.
     * @param context - Current rendering or routing context.
     * @returns The rendered `else if` condition block.
     */
    private renderElseIfBranch(
        branch: ElseIfBranch,
        parentLaneId: string,
        rendered: RenderedDiagram,
        context: BranchRenderContext,
    ): HTMLElement {
        const block = this.renderBranchConditionRow(
            parentLaneId,
            `else if ${branch.condition.text}`,
            rendered,
            undefined,
            context,
        );

        this.renderBranchStatements(
            branch.statements,
            rendered,
            {
                branchIndentLevel: context.branchIndentLevel + 1,
            },
        );

        return block;
    }

    /**
     * Renders every statement in one conditional branch.
     *
     * @param statements - Statements to inspect, validate, render, or connect.
     * @param rendered - Rendered diagram being read or updated.
     * @param context - Current rendering or routing context.
     */
    private renderBranchStatements(
        statements: Statement[],
        rendered: RenderedDiagram,
        context: BranchRenderContext,
    ): void {
        for (const statement of statements) {
            this.renderStatement(statement, rendered, context);
        }
    }

    /**
     * Resolves deferred `goto` and `wait` references after labels are available.
     *
     * @param rendered - Rendered diagram being read or updated.
     */
    private resolvePendingReferences(rendered: RenderedDiagram): void {
        for (const pending of rendered.pendingReferences) {
            const anchor = rendered.getLabel(pending.target);

            if (pending.kind === "wait") {
                this.createEdge(
                    rendered,
                    "wait",
                    anchor,
                    pending.blockElement,
                    pending.text,
                );

                rendered.alignments.push({
                    box: pending.blockElement,
                    anchor,
                    kind: "same-top",
                });
            } else if (pending.kind === "goto") {
                this.createEdge(
                    rendered,
                    "goto",
                    pending.blockElement,
                    anchor,
                    pending.text,
                );
            } else {
                const neverValue: never = pending.kind;
                throw new Error(`Unknown pending reference kind: ${neverValue}`);
            }
        }

        rendered.pendingReferences.length = 0;
    }

    /**
     * Creates and registers one semantic edge.
     *
     * @param rendered - Rendered diagram being read or updated.
     * @param kind - Semantic kind to test or assign.
     * @param source - Source element, rectangle, point, or segment.
     * @param target - Target element, point, reference, or route endpoint.
     * @param text - Text to display, parse, or sanitize.
     */
    private createEdge(
        rendered: RenderedDiagram,
        kind: EdgeKind,
        source: HTMLElement,
        target: HTMLElement,
        text?: string,
    ): void {
        const edge: RenderEdge = {
            id: this.nextEdgeId(kind),
            kind,
            source,
            target,
        };

        if (text !== undefined) {
            edge.text = text;
        }

        rendered.edges.push(edge);
    }

    /**
     * Registers a rendered node and its statement and layout associations.
     *
     * @param rendered - Rendered diagram being read or updated.
     * @param id - Renderer-generated identifier.
     * @param laneId - Identifier of the relevant lane.
     * @param role - Semantic role assigned to the node.
     * @param element - HTML element to inspect or modify.
     * @param statement - Statement being processed.
     * @param includeInFlow - Whether to include the element in ordered flow layout.
     */
    private registerNode(
        rendered: RenderedDiagram,
        id: string,
        laneId: string,
        role: RenderNodeRole,
        element: HTMLElement,
        statement?: Statement,
        includeInFlow: boolean = true,
    ): void {
        const node: RenderNode = {
            id,
            laneId,
            role,
            element,
        };

        if (statement !== undefined) {
            node.statement = statement;
            rendered.statementElements.set(statement, element);
        }

        rendered.nodes.set(id, node);
        rendered.nodeElements.set(id, element);

        if (includeInFlow) {
            rendered.addOrderedElement(laneId, element);
        }

        element.id = id;
        element.classList.add(`role-${role}`);
        element.classList.add(`lane-${this.safeClassName(laneId)}`);
    }

    /**
     * Creates a positioned block element with the supplied CSS classes.
     *
     * @param className - CSS class string assigned to the new element.
     * @returns The newly created positioned block element.
     */
    private createBlock(className: string): HTMLElement {
        const element = document.createElement("div");

        element.className = className;
        element.style.position = "relative";

        return element;
    }

    /**
     * Creates a `div` element with the supplied CSS classes.
     *
     * @param className - CSS class string assigned to the new element.
     * @returns The newly created `div` element.
     */
    private createDiv(className: string): HTMLDivElement {
        const element = document.createElement("div");

        element.className = className;

        return element;
    }

    /**
     * Creates the SVG overlay used to draw routed arrows.
     *
     * @returns The newly created SVG overlay element.
     */
    private createSvgLayer(): SVGSVGElement {
        const svg = document.createElementNS(
            "http://www.w3.org/2000/svg",
            "svg",
        );

        svg.classList.add("diagram-arrow-layer");

        return svg;
    }

    /**
     * Generates the next unique node identifier.
     *
     * @param laneId - Identifier of the relevant lane.
     * @param role - Semantic role assigned to the node.
     * @returns A unique node identifier.
     */
    private nextNodeId(laneId: string, role: string): string {
        this.nodeCounter++;
        return `${this.safeId(laneId)}_${role}_${this.nodeCounter}`;
    }

    /**
     * Generates the next unique edge identifier.
     *
     * @param kind - Semantic kind to test or assign.
     * @returns A unique edge identifier.
     */
    private nextEdgeId(kind: string): string {
        this.edgeCounter++;
        return `edge_${kind}_${this.edgeCounter}`;
    }

    /**
     * Converts arbitrary text into a safe HTML identifier fragment.
     *
     * @param text - Text to display, parse, or sanitize.
     * @returns Text containing only characters allowed by the renderer for identifiers.
     */
    private safeId(text: string): string {
        return text.replace(/[^A-Za-z0-9_-]/g, "_");
    }

    /**
     * Converts arbitrary text into a safe CSS class-name fragment.
     *
     * @param text - Text to display, parse, or sanitize.
     * @returns Text containing only characters allowed by the renderer for class names.
     */
    private safeClassName(text: string): string {
        return this.safeId(text);
    }
}
