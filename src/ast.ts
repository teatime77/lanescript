// ast.ts

/** Identifies every node type currently supported by the workflow DSL. */
export type NodeKind =
    | "diagram"
    | "lane"
    | "label"
    | "do"
    | "if"
    | "elseIf"
    | "goto"
    | "wait";

/** Describes a one-based location in the DSL source text. */
export class SourceLocation {
    /**
     * Creates a source location.
     *
     * @param line - One-based source line.
     * @param column - One-based source column.
     */
    constructor(
        public readonly line: number,
        public readonly column: number = 1,
    ) { }
}

/** Represents a lexer, parser, or semantic validation error. */
export class Diagnostic {
    /**
     * Creates a diagnostic.
     *
     * @param message - Human-readable error message.
     * @param location - Optional source location associated with the error.
     */
    constructor(
        public readonly message: string,
        public readonly location?: SourceLocation,
    ) { }

    /** Returns the diagnostic in a user-facing text format. */
    public toString(): string {
        if (!this.location) {
            return this.message;
        }

        return `Line ${this.location.line}, column ${this.location.column}: ${this.message}`;
    }
}

/** Base class for all abstract syntax tree nodes. */
export abstract class AstNode {
    /**
     * Creates an AST node.
     *
     * @param kind - Discriminant identifying the concrete node type.
     * @param location - Optional source location of the node.
     */
    protected constructor(
        public readonly kind: NodeKind,
        public readonly location?: SourceLocation,
    ) { }
}

/** Base class for executable and label statements. */
export abstract class Statement extends AstNode {
    /**
     * Creates a statement.
     *
     * @param kind - Discriminant identifying the statement type.
     * @param laneId - Identifier of the lane containing the statement.
     * @param location - Optional source location of the statement.
     */
    protected constructor(
        kind: NodeKind,
        public readonly laneId: string,
        location?: SourceLocation,
    ) {
        super(kind, location);
    }
}

/** Identifies a label by its lane and label identifiers. */
export class TargetRef {
    /**
     * Creates a target reference.
     *
     * @param laneId - Identifier of the target lane.
     * @param labelId - Identifier of the target label.
     */
    constructor(
        public readonly laneId: string,
        public readonly labelId: string,
    ) { }

    /**
     * Parses a target in `laneId.labelId` form.
     *
     * @param text - Target reference text.
     * @returns Parsed target reference.
     * @throws Error if the text does not contain two valid non-empty parts.
     */
    public static parse(text: string): TargetRef {
        const parts = text.trim().split(".");

        if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
            throw new Error(`Invalid target reference: ${text}`);
        }

        return new TargetRef(parts[0]!, parts[1]!);
    }

    /** Returns the canonical `laneId.labelId` representation. */
    public toString(): string {
        return `${this.laneId}.${this.labelId}`;
    }
}

/** Stores the source text of an `if` or `else if` condition. */
export class Condition {
    /** @param text - Condition text without the DSL keyword. */
    constructor(
        public readonly text: string,
    ) { }
}

/** Root node containing declarations and globally ordered statements. */
export class DiagramDocument extends AstNode {
    /** Lane declarations in source order. */
    public readonly lanes: LaneDecl[];

    /**
     * Statements in global execution order.
     *
     * Lane switches change the lane assigned to following statements without
     * changing this global sequence.
     */
    public readonly statements: Statement[];

    /**
     * Creates a diagram document.
     *
     * @param lanes - Initial lane declarations.
     * @param statements - Initial globally ordered statements.
     * @param location - Optional source location of the document.
     */
    constructor(
        lanes: LaneDecl[] = [],
        statements: Statement[] = [],
        location?: SourceLocation,
    ) {
        super("diagram", location);
        this.lanes = lanes;
        this.statements = statements;
    }

    /** @param lane - Lane declaration to append. */
    public addLane(lane: LaneDecl): void {
        this.lanes.push(lane);
    }

    /**
     * Appends a statement to the global sequence and its owning lane.
     *
     * @param statement - Statement to append.
     */
    public addStatement(statement: Statement): void {
        this.statements.push(statement);
        this.findLane(statement.laneId)?.addStatement(statement);
    }

    /**
     * Finds a declared lane.
     *
     * @param laneId - Lane identifier to find.
     * @returns Matching declaration, or `undefined` when no match exists.
     */
    public findLane(laneId: string): LaneDecl | undefined {
        return this.lanes.find((lane) => lane.id === laneId);
    }

    /** Returns every label, including labels nested inside conditional branches. */
    public getAllLabels(): LabelStatement[] {
        return collectLabels(this.statements);
    }

    /**
     * Finds a label by lane and label identifier.
     *
     * @param laneId - Identifier of the label's lane.
     * @param labelId - Label identifier.
     * @returns Matching label, or `undefined` when no match exists.
     */
    public findLabel(
        laneId: string,
        labelId: string,
    ): LabelStatement | undefined {
        return this.getAllLabels().find(
            (label) => label.laneId === laneId && label.id === labelId,
        );
    }

    /** Returns semantic diagnostics for the complete document. */
    public validate(): Diagnostic[] {
        const diagnostics: Diagnostic[] = [];

        this.validateDuplicateLanes(diagnostics);
        this.validateDuplicateLabels(diagnostics);
        this.validateStatements(this.statements, diagnostics);

        return diagnostics;
    }

    /**
     * Adds diagnostics for duplicate lane identifiers.
     *
     * @param diagnostics - Collection that receives validation diagnostics.
     */
    private validateDuplicateLanes(diagnostics: Diagnostic[]): void {
        const seen = new Set<string>();

        for (const lane of this.lanes) {
            if (seen.has(lane.id)) {
                diagnostics.push(
                    new Diagnostic(
                        `Duplicate lane id: ${lane.id}`,
                        lane.location,
                    ),
                );
            } else {
                seen.add(lane.id);
            }
        }
    }

    /**
     * Adds diagnostics for duplicate label identifiers within a lane.
     *
     * @param diagnostics - Collection that receives validation diagnostics.
     */
    private validateDuplicateLabels(diagnostics: Diagnostic[]): void {
        const seen = new Set<string>();

        for (const label of this.getAllLabels()) {
            const key = `${label.laneId}.${label.id}`;

            if (seen.has(key)) {
                diagnostics.push(
                    new Diagnostic(
                        `Duplicate label id in lane "${label.laneId}": ${label.id}`,
                        label.location,
                    ),
                );
            } else {
                seen.add(key);
            }
        }
    }

    /**
     * Recursively validates statements and their nested conditional branches.
     *
     * @param statements - Statements to inspect, validate, render, or connect.
     * @param diagnostics - Collection that receives validation diagnostics.
     */
    private validateStatements(
        statements: Statement[],
        diagnostics: Diagnostic[],
    ): void {
        for (const statement of statements) {
            if (!this.findLane(statement.laneId)) {
                diagnostics.push(
                    new Diagnostic(
                        `Unknown statement lane: ${statement.laneId}`,
                        statement.location,
                    ),
                );
            }

            if (statement instanceof GotoStatement) {
                this.validateGoto(statement, diagnostics);
            } else if (statement instanceof WaitStatement) {
                this.validateTarget(
                    statement.target,
                    diagnostics,
                    statement.location,
                );
            } else if (statement instanceof IfStatement) {
                this.validateStatements(statement.thenStatements, diagnostics);

                for (const branch of statement.elseIfBranches) {
                    this.validateStatements(branch.statements, diagnostics);
                }

                this.validateStatements(statement.elseStatements, diagnostics);
            }
        }
    }

    /**
     * Validates the destination of a `goto` statement.
     *
     * @param statement - Statement being processed.
     * @param diagnostics - Collection that receives validation diagnostics.
     */
    private validateGoto(
        statement: GotoStatement,
        diagnostics: Diagnostic[],
    ): void {
        if (!this.findLabel(statement.laneId, statement.labelId)) {
            diagnostics.push(
                new Diagnostic(
                    `Unknown goto label "${statement.labelId}" in lane "${statement.laneId}"`,
                    statement.location,
                ),
            );
        }
    }

    /**
     * Validates a cross-statement target reference.
     *
     * @param target - Target element, point, reference, or route endpoint.
     * @param diagnostics - Collection that receives validation diagnostics.
     * @param location - Optional source location associated with the diagnostic.
     */
    private validateTarget(
        target: TargetRef,
        diagnostics: Diagnostic[],
        location?: SourceLocation,
    ): void {
        if (!this.findLane(target.laneId)) {
            diagnostics.push(
                new Diagnostic(
                    `Unknown target lane: ${target.laneId}`,
                    location,
                ),
            );
            return;
        }

        if (!this.findLabel(target.laneId, target.labelId)) {
            diagnostics.push(
                new Diagnostic(
                    `Unknown target label: ${target.toString()}`,
                    location,
                ),
            );
        }
    }
}

/** Declares a workflow lane. */
export class LaneDecl extends AstNode {
    /** Statements assigned to the lane, preserving their global order. */
    public readonly statements: Statement[];

    /**
     * Creates a lane declaration.
     *
     * @param id - Unique lane identifier.
     * @param title - User-facing lane title.
     * @param statements - Initial statements assigned to the lane.
     * @param location - Optional source location of the declaration.
     */
    constructor(
        public readonly id: string,
        public readonly title: string,
        statements: Statement[] = [],
        location?: SourceLocation,
    ) {
        super("lane", location);
        this.statements = statements;
    }

    /** @param statement - Statement to append to the lane. */
    public addStatement(statement: Statement): void {
        this.statements.push(statement);
    }

    /**
     * Finds a label inside this lane, including nested branches.
     *
     * @param labelId - Label identifier to find.
     * @returns Matching label, or `undefined` when no match exists.
     */
    public findLabel(labelId: string): LabelStatement | undefined {
        return this.getAllLabels().find((label) => label.id === labelId);
    }

    /** Returns all labels in this lane, including labels in nested branches. */
    public getAllLabels(): LabelStatement[] {
        return collectLabels(this.statements);
    }
}

/** Declares an addressable label in a lane. */
export class LabelStatement extends Statement {
    /**
     * Creates a label statement.
     *
     * @param id - Label identifier, unique within its lane.
     * @param laneId - Identifier of the containing lane.
     * @param location - Optional source location of the statement.
     */
    constructor(
        public readonly id: string,
        laneId: string,
        location?: SourceLocation,
    ) {
        super("label", laneId, location);
    }
}

/** Represents a normal workflow action. */
export class DoStatement extends Statement {
    /**
     * Creates an action statement.
     *
     * @param text - User-facing action text.
     * @param laneId - Identifier of the containing lane.
     * @param location - Optional source location of the statement.
     */
    constructor(
        public readonly text: string,
        laneId: string,
        location?: SourceLocation,
    ) {
        super("do", laneId, location);
    }
}

/** Represents a structured conditional block. */
export class IfStatement extends Statement {
    /** Statements in the first branch. */
    public readonly thenStatements: Statement[];

    /** Ordered `else if` branches. */
    public readonly elseIfBranches: ElseIfBranch[];

    /** Statements in the optional final `else` branch. */
    public readonly elseStatements: Statement[];

    /**
     * Creates a conditional statement.
     *
     * @param condition - Condition of the first branch.
     * @param laneId - Lane containing the conditional header.
     * @param thenStatements - Initial first-branch statements.
     * @param elseIfBranches - Initial `else if` branches.
     * @param elseStatements - Initial final-branch statements.
     * @param location - Optional source location of the statement.
     */
    constructor(
        public readonly condition: Condition,
        laneId: string,
        thenStatements: Statement[] = [],
        elseIfBranches: ElseIfBranch[] = [],
        elseStatements: Statement[] = [],
        location?: SourceLocation,
    ) {
        super("if", laneId, location);
        this.thenStatements = thenStatements;
        this.elseIfBranches = elseIfBranches;
        this.elseStatements = elseStatements;
    }

    /** @param statement - Statement to append to the first branch. */
    public addThenStatement(statement: Statement): void {
        this.thenStatements.push(statement);
    }

    /** @param branch - `else if` branch to append. */
    public addElseIfBranch(branch: ElseIfBranch): void {
        this.elseIfBranches.push(branch);
    }

    /** @param statement - Statement to append to the final `else` branch. */
    public addElseStatement(statement: Statement): void {
        this.elseStatements.push(statement);
    }
}

/** Represents one `else if` branch. */
export class ElseIfBranch extends AstNode {
    /** Statements belonging to this branch. */
    public readonly statements: Statement[];

    /**
     * Creates an `else if` branch.
     *
     * @param condition - Branch condition.
     * @param statements - Initial branch statements.
     * @param location - Optional source location of the branch header.
     */
    constructor(
        public readonly condition: Condition,
        statements: Statement[] = [],
        location?: SourceLocation,
    ) {
        super("elseIf", location);
        this.statements = statements;
    }

    /** @param statement - Statement to append to the branch. */
    public addStatement(statement: Statement): void {
        this.statements.push(statement);
    }
}

/** Transfers execution to a label in the same lane. */
export class GotoStatement extends Statement {
    /**
     * Creates a `goto` statement.
     *
     * @param labelId - Destination label identifier.
     * @param laneId - Identifier of the containing lane.
     * @param location - Optional source location of the statement.
     */
    constructor(
        public readonly labelId: string,
        laneId: string,
        location?: SourceLocation,
    ) {
        super("goto", laneId, location);
    }
}

/** Waits for a label in another or the same lane. */
export class WaitStatement extends Statement {
    /**
     * Creates a `wait` statement.
     *
     * @param target - Label whose completion releases the wait.
     * @param laneId - Identifier of the containing lane.
     * @param location - Optional source location of the statement.
     */
    constructor(
        public readonly target: TargetRef,
        laneId: string,
        location?: SourceLocation,
    ) {
        super("wait", laneId, location);
    }
}

/**
 * Recursively collects label statements from a statement list.
 *
 * @param statements - Statements to inspect, validate, render, or connect.
 * @returns Every label found in the statement list and its nested branches.
 */
function collectLabels(statements: readonly Statement[]): LabelStatement[] {
    const labels: LabelStatement[] = [];

    for (const statement of statements) {
        if (statement instanceof LabelStatement) {
            labels.push(statement);
            continue;
        }

        if (!(statement instanceof IfStatement)) {
            continue;
        }

        labels.push(...collectLabels(statement.thenStatements));

        for (const branch of statement.elseIfBranches) {
            labels.push(...collectLabels(branch.statements));
        }

        labels.push(...collectLabels(statement.elseStatements));
    }

    return labels;
}
