// parser.ts

import {
    Condition,
    DiagramDocument,
    Diagnostic,
    DoStatement,
    ElseIfBranch,
    GotoStatement,
    IfStatement,
    LabelStatement,
    SourceLocation,
    type Statement,
    TargetRef,
    ThreadDecl,
    WaitStatement,
} from "./ast.js";
import {
    DiagramLexer,
    type Token,
    type TokenKind,
} from "./lexer.js";

/** Contains a parsed document and all diagnostics produced while parsing it. */
export class ParseResult {
    /**
     * Creates a parse result.
     *
     * @param document - Parsed document, which may be partially valid.
     * @param diagnostics - Lexer, parser, and semantic diagnostics.
     */
    constructor(
        public readonly document: DiagramDocument,
        public readonly diagnostics: Diagnostic[],
    ) { }

    /** Indicates whether the source was parsed without diagnostics. */
    public get ok(): boolean {
        return this.diagnostics.length === 0;
    }
}

/** Parses the tokenized workflow DSL into a {@link DiagramDocument}. */
export class DiagramParser {
    private tokens: Token[] = [];
    private position = 0;
    private diagnostics: Diagnostic[] = [];
    private currentThreadId: string | undefined;

    /**
     * Parses workflow DSL source text.
     *
     * Parsing continues after recoverable errors so the returned result can
     * contain multiple diagnostics from one pass.
     *
     * @param source - Workflow DSL source text.
     * @returns Parsed document and accumulated diagnostics.
     */
    public parse(source: string): ParseResult {
        const lexerResult = new DiagramLexer().tokenize(source);

        this.tokens = lexerResult.tokens;
        this.position = 0;
        this.diagnostics = [...lexerResult.diagnostics];
        this.currentThreadId = undefined;

        const document = new DiagramDocument();

        while (!this.is("eof")) {
            if (this.is("thread")) {
                document.addThread(this.parseThreadDeclaration());
                continue;
            }

            const statement = this.parseStatement();

            if (statement) {
                document.addStatement(statement);
            }
        }

        this.diagnostics.push(...document.validate());

        return new ParseResult(document, this.diagnostics);
    }

    /**
     * Parses the current thread declaration token.
     *
     * @returns The parsed thread declaration.
     */
    private parseThreadDeclaration(): ThreadDecl {
        const token = this.expect("thread");

        return new ThreadDecl(
            token.args[0] ?? "",
            token.args[1] ?? "",
            [],
            this.location(token),
        );
    }

    /**
     * Parses the statement beginning at the current token.
     *
     * @returns The parsed statement, or `undefined` when the token only changes parser state.
     */
    private parseStatement(): Statement | undefined {
        const token = this.peek();

        switch (token.kind) {
            case "lane":
                this.advance();
                this.currentThreadId = token.args[0] ?? "";
                return undefined;

            case "label":
                this.advance();
                return new LabelStatement(
                    token.args[0] ?? "",
                    this.requireCurrentThreadId(token),
                    this.location(token),
                );

            case "do":
                this.advance();
                return new DoStatement(
                    token.args[0] ?? "",
                    this.requireCurrentThreadId(token),
                    this.location(token),
                );

            case "goto":
                this.advance();
                return new GotoStatement(
                    token.args[0] ?? "",
                    this.requireCurrentThreadId(token),
                    this.location(token),
                );

            case "wait":
                this.advance();
                return new WaitStatement(
                    TargetRef.parse(token.args[0] ?? ""),
                    this.requireCurrentThreadId(token),
                    this.location(token),
                );

            case "if":
                return this.parseIf();

            case "elseif":
            case "else":
            case "endif":
                this.error(`Unexpected "${token.raw}" without matching "if"`, token);
                this.advance();
                return undefined;

            case "thread":
                this.error("Thread declaration is not allowed inside a conditional block", token);
                this.advance();
                return undefined;

            case "eof":
                return undefined;

            default: {
                const neverKind: never = token.kind;
                throw new Error(`Unknown token kind: ${neverKind}`);
            }
        }
    }

    /**
     * Parses an `if` statement and all nested branches through its terminator.
     *
     * @returns The parsed conditional statement.
     */
    private parseIf(): IfStatement {
        const ifToken = this.expect("if");
        const statement = new IfStatement(
            new Condition(ifToken.args[0] ?? ""),
            this.requireCurrentThreadId(ifToken),
            [],
            [],
            [],
            this.location(ifToken),
        );

        for (const child of this.parseStatementsUntil([
            "elseif",
            "else",
            "endif",
            "eof",
        ])) {
            statement.addThenStatement(child);
        }

        while (this.is("elseif")) {
            const elseIfToken = this.expect("elseif");
            const branch = new ElseIfBranch(
                new Condition(elseIfToken.args[0] ?? ""),
                [],
                this.location(elseIfToken),
            );

            for (const child of this.parseStatementsUntil([
                "elseif",
                "else",
                "endif",
                "eof",
            ])) {
                branch.addStatement(child);
            }

            statement.addElseIfBranch(branch);
        }

        if (this.is("else")) {
            this.advance();

            for (const child of this.parseStatementsUntil([
                "endif",
                "eof",
            ])) {
                statement.addElseStatement(child);
            }
        }

        if (this.is("endif")) {
            this.advance();
        } else {
            this.error('Missing "endif"', this.peek());
        }

        return statement;
    }

    /**
     * Parses statements until one of the supplied stopping token kinds is reached.
     *
     * @param stopKinds - Token kinds that terminate the current statement list.
     * @returns The parsed statements preceding the stopping token.
     */
    private parseStatementsUntil(stopKinds: readonly TokenKind[]): Statement[] {
        const statements: Statement[] = [];

        while (!stopKinds.includes(this.peek().kind)) {
            const statement = this.parseStatement();

            if (statement) {
                statements.push(statement);
            }
        }

        return statements;
    }

    /**
     * Returns the selected thread identifier or records a diagnostic when none is selected.
     *
     * @param token - Lexer token associated with the operation.
     * @returns The current thread identifier, or an empty string after reporting an error.
     */
    private requireCurrentThreadId(token: Token): string {
        if (this.currentThreadId !== undefined && this.currentThreadId !== "") {
            return this.currentThreadId;
        }

        this.error(
            'A lane must be selected before this statement. Use syntax like "|user|".',
            token,
        );

        return "";
    }

    /**
     * Determines whether the current token has a specified kind.
     *
     * @param kind - Semantic kind to test or assign.
     * @returns Whether the current token has the requested kind.
     */
    private is(kind: TokenKind): boolean {
        return this.peek().kind === kind;
    }

    /**
     * Returns the current token without advancing the parser.
     *
     * @returns The current token.
     */
    private peek(): Token {
        return this.tokens[this.position]!;
    }

    /**
     * Returns the current token and advances unless it is the end-of-file token.
     *
     * @returns The token that was current before advancing.
     */
    private advance(): Token {
        const current = this.peek();

        if (current.kind !== "eof") {
            this.position++;
        }

        return current;
    }

    /**
     * Consumes a token of the expected kind or records a diagnostic.
     *
     * @param kind - Semantic kind to test or assign.
     * @returns The current token, whether or not it matched the expected kind.
     */
    private expect(kind: TokenKind): Token {
        const token = this.peek();

        if (token.kind === kind) {
            this.advance();
        } else {
            this.error(`Expected "${kind}", but found "${token.raw}"`, token);
        }

        return token;
    }

    /**
     * Creates an AST source location from a lexer token.
     *
     * @param token - Lexer token associated with the operation.
     * @returns A source location with the token line and column.
     */
    private location(token: Token): SourceLocation {
        return new SourceLocation(token.line, token.column);
    }

    /**
     * Adds a parser diagnostic associated with a token.
     *
     * @param message - Diagnostic message to record.
     * @param token - Lexer token associated with the operation.
     */
    private error(message: string, token: Token): void {
        this.diagnostics.push(
            new Diagnostic(message, this.location(token)),
        );
    }
}
