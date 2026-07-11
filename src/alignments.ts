import type {
    AlignmentDependency,
    RenderedDiagram,
} from "./html_renderer.js";

/**
 * Parses a CSS pixel value and returns a finite numeric value.
 *
 * @param value - Value to parse, format, or constrain.
 * @returns The parsed number, or `0` when the value is not finite.
 */
function pxNum(value: string): number {
    const n = Number.parseFloat(value);
    return Number.isFinite(n) ? n : 0;
}

/**
 * Finds the thread lane that contains an element.
 *
 * @param element - HTML element to inspect or modify.
 * @returns The containing `.diagram-thread` element.
 */
function getThreadElement(element: HTMLElement): HTMLElement {
    let parent: HTMLElement | null = element;

    while (parent && !parent.classList.contains("diagram-thread")) {
        parent = parent.parentElement;
    }

    if (!parent) {
        throw new Error(`Element is not inside .diagram-thread: ${element.id}`);
    }

    return parent;
}

/**
 * Returns the layout elements of a thread in document order.
 *
 * @param thread - Thread lane whose layout elements are inspected.
 * @returns The thread layout elements in DOM order.
 */
function getOrderedLayoutElements(thread: HTMLElement): HTMLElement[] {
    return Array.from(
        thread.querySelectorAll<HTMLElement>(
            ".diagram-layout-element",
        ),
    );
}

/**
 * Builds a compact diagnostic description of an HTML element.
 *
 * @param element - HTML element to inspect or modify.
 * @returns A compact string containing the element tag, identifier, classes, and text.
 */
function describeElement(element: HTMLElement): string {
    const id = element.id ? `#${element.id}` : "";
    const className = element.className ? `.${String(element.className).replace(/\s+/g, ".")}` : "";
    const text = element.textContent?.trim() ?? "";

    return `${element.tagName.toLowerCase()}${id}${className} "${text}"`;
}

/**
 * Determines whether an unresolved alignment precedes a target element in its thread.
 *
 * @param pending - Elements whose alignment dependencies remain unresolved.
 * @param thread - Thread lane whose layout elements are inspected.
 * @param target - Target element, point, reference, or route endpoint.
 * @returns Whether an unresolved element occurs before the target.
 */
function hasPendingBefore(
    pending: Set<HTMLElement>,
    thread: HTMLElement,
    target: HTMLElement,
): boolean {
    const elements = getOrderedLayoutElements(thread);
    const targetIndex = elements.indexOf(target);

    if (targetIndex < 0) {
        throw new Error(
            `Target is not inside its thread layout list: ${describeElement(target)}`,
        );
    }

    for (let i = 0; i < targetIndex; i++) {
        if (pending.has(elements[i]!)) {
            return true;
        }
    }

    return false;
}

/**
 * Determines whether an alignment dependency can be resolved without using unstable positions.
 *
 * @param dependency - Alignment dependency to evaluate or apply.
 * @param pending - Elements whose alignment dependencies remain unresolved.
 * @returns Whether the dependency can be resolved using stable positions.
 */
function canResolveAlignment(
    dependency: AlignmentDependency,
    pending: Set<HTMLElement>,
): boolean {
    const boxThread = getThreadElement(dependency.box);
    const anchorThread = getThreadElement(dependency.anchor);

    /*
     * An unresolved anchor can still move vertically, so its dependent box
     * cannot be aligned yet.
     */
    if (pending.has(dependency.anchor)) {
        return false;
    }

    if (hasPendingBefore(pending, boxThread, dependency.box)) {
        return false;
    }

    if (hasPendingBefore(pending, anchorThread, dependency.anchor)) {
        return false;
    }

    return true;
}

/**
 * Moves an element downward until it satisfies one vertical alignment dependency.
 *
 * @param dependency - Alignment dependency to evaluate or apply.
 */
function alignElementY(
    dependency: AlignmentDependency,
): void {
    const box = dependency.box;
    const anchor = dependency.anchor;

    const boxRect = box.getBoundingClientRect();
    const anchorRect = anchor.getBoundingClientRect();

    const boxTop = boxRect.top + window.scrollY;
    const anchorTop = anchorRect.top + window.scrollY;
    const anchorBottom = anchorRect.bottom + window.scrollY;

    let targetTop: number;

    if (dependency.kind === "same-top") {
        targetTop = anchorTop;
    } else if (dependency.kind === "same-center-y") {
        targetTop = anchorTop + anchorRect.height / 2 - boxRect.height / 2;
    } else if (dependency.kind === "below") {
        const verticalGap = 24;
        targetTop = anchorBottom + verticalGap;
    } else {
        const neverValue: never = dependency.kind;
        throw new Error(`Unknown alignment kind: ${neverValue}`);
    }

    const delta = targetTop - boxTop;

    /*
     * The top-to-bottom layout only pushes blocks downward. Moving a block
     * upward could reverse execution order or introduce overlap.
     */
    if (delta <= 0) {
        return;
    }

    const currentMarginTop = pxNum(window.getComputedStyle(box).marginTop);
    box.style.marginTop = `${currentMarginTop + delta}px`;
}

/**
 * Resolves all recorded vertical alignment dependencies.
 *
 * Dependencies are processed only after their anchors and earlier layout
 * elements are stable. Elements are moved downward by increasing their top
 * margin; they are never moved upward because that could reverse execution
 * order or introduce overlap.
 *
 * @param rendered - Rendered diagram whose alignment dependencies are applied.
 * @throws Error if a dependency references an element outside its thread or
 * if the dependency graph cannot be resolved.
 */
export function resolveAlignments(rendered: RenderedDiagram): void {
    const dependencies = [...rendered.alignments];
    const pending = new Set(dependencies.map((x) => x.box));

    while (dependencies.length > 0) {
        const sizeBefore = dependencies.length;
        let resolvedIndex = -1;

        for (let i = 0; i < dependencies.length; i++) {
            const dependency = dependencies[i]!;

            if (!canResolveAlignment(dependency, pending)) {
                continue;
            }

            alignElementY(dependency);
            pending.delete(dependency.box);
            resolvedIndex = i;
            break;
        }

        if (resolvedIndex >= 0) {
            dependencies.splice(resolvedIndex, 1);
        }

        if (dependencies.length === sizeBefore) {
            throw new Error(
                "Cannot resolve alignment dependencies. There may be a cycle.",
            );
        }
    }
}