// lexer.ts

import { Diagnostic, SourceLocation } from "./ast.js";

/** Identifies token types emitted by {@link DiagramLexer}. */
export type TokenKind =
    | "laneDeclaration"
    | "laneSwitch"
    | "label"
    | "do"
    | "if"
    | "elseif"
    | "else"
    | "endif"
    | "goto"
    | "wait"
    | "eof";

/** Represents one lexical token. */
export type Token = {
    /** Token category. */
    kind: TokenKind;

    /** Captured arguments with surrounding whitespace removed. */
    args: string[];

    /** One-based source line. */
    line: number;

    /** One-based source column. */
    column: number;

    /** Original source line. */
    raw: string;
};

/** Defines one line-oriented lexer rule. */
export type LexerRule = {
    /** Token category produced by the rule. */
    kind: TokenKind;

    /** Regular expression matched against a trimmed source line. */
    regex: RegExp;
};

/** Contains tokens and lexical diagnostics. */
export class LexerResult {
    /**
     * Creates a lexer result.
     *
     * @param tokens - Tokens produced from the source.
     * @param diagnostics - Errors encountered while tokenizing.
     */
    constructor(
        public readonly tokens: Token[],
        public readonly diagnostics: Diagnostic[],
    ) { }
}

/** Tokenizes the line-oriented workflow DSL. */
export class DiagramLexer {
    private readonly id = "[A-Za-z_][A-Za-z0-9_-]*";
    private readonly target = `${this.id}\\.${this.id}`;
    private readonly rules: readonly LexerRule[];

    /** Creates a lexer with the currently supported DSL rules. */
    constructor() {
        this.rules = [
            {
                kind: "laneDeclaration",
                regex: new RegExp(`^lane\\s+(${this.id})\\s*:\\s*(.+)$`),
            },
            {
                kind: "laneSwitch",
                regex: new RegExp(`^\\|(${this.id})\\|$`),
            },
            {
                kind: "label",
                regex: new RegExp(`^label\\s+(${this.id})$`),
            },
            {
                kind: "do",
                regex: /^:(.+);$/,
            },
            {
                kind: "do",
                regex: /^do\s+(.+)$/,
            },
            {
                kind: "elseif",
                regex: /^else\s+if\s+(.+?):?$/,
            },
            {
                kind: "if",
                regex: /^if\s+(.+?):?$/,
            },
            {
                kind: "else",
                regex: /^else:?$/,
            },
            {
                kind: "endif",
                regex: /^end\s*if$|^endif$/,
            },
            {
                kind: "goto",
                regex: new RegExp(`^goto\\s+(${this.id})$`),
            },
            {
                kind: "wait",
                regex: new RegExp(`^wait\\s+(${this.target})$`),
            },
        ];
    }

    /**
     * Tokenizes source text.
     *
     * Blank lines and lines beginning with `#` or `//` are ignored. Every
     * non-empty line must match exactly one lexer rule.
     *
     * @param source - Workflow DSL source text.
     * @returns Tokens followed by an explicit end-of-file token and any
     * lexical diagnostics.
     */
    public tokenize(source: string): LexerResult {
        const tokens: Token[] = [];
        const diagnostics: Diagnostic[] = [];
        const lines = source.replace(/\r\n/g, "\n").split("\n");

        for (let index = 0; index < lines.length; index++) {
            const raw = lines[index]!;
            const trimmed = raw.trim();

            if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//")) {
                continue;
            }

            const line = index + 1;
            const column = this.firstNonSpaceColumn(raw);
            const token = this.matchLine(trimmed, raw, line, column);

            if (token) {
                tokens.push(token);
            } else {
                diagnostics.push(
                    new Diagnostic(
                        `Unknown syntax: ${trimmed}`,
                        new SourceLocation(line, column),
                    ),
                );
            }
        }

        tokens.push({
            kind: "eof",
            args: [],
            line: lines.length + 1,
            column: 1,
            raw: "",
        });

        return new LexerResult(tokens, diagnostics);
    }

    /**
     * Matches one normalized source line against the ordered lexer rules.
     *
     * @param trimmed - Trimmed source line used for rule matching.
     * @param raw - Original untrimmed source line.
     * @param line - One-based source line number.
     * @param column - One-based source column number.
     * @returns The matched token, or `undefined` when no rule accepts the line.
     */
    private matchLine(
        trimmed: string,
        raw: string,
        line: number,
        column: number,
    ): Token | undefined {
        for (const rule of this.rules) {
            const match = trimmed.match(rule.regex);

            if (!match) {
                continue;
            }

            return {
                kind: rule.kind,
                args: match.slice(1).map((argument) => argument.trim()),
                line,
                column,
                raw,
            };
        }

        return undefined;
    }

    /**
     * Returns the one-based column of the first non-whitespace character.
     *
     * @param line - One-based source line number.
     * @returns The one-based column number, or `1` for an all-whitespace line.
     */
    private firstNonSpaceColumn(line: string): number {
        const index = line.search(/\S/);
        return index < 0 ? 1 : index + 1;
    }
}
