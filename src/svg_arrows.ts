// svg_arrows.ts

import {
    type EdgeKind,
    type RenderEdge,
    type RenderedDiagram,
    type RenderedIfScope,
} from "./html_renderer.js";

type Point = {
    x: number;
    y: number;
};

type Rect = {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    centerX: number;
    centerY: number;
};

type Direction =
    | "up"
    | "right"
    | "down"
    | "left";

type Axis =
    | "none"
    | "horizontal"
    | "vertical";

type Segment = {
    start: Point;
    end: Point;
};

type Connection = {
    source: Point;
    target: Point;
    sourceDirection: Direction;
    targetDirection: Direction;
};

type RouteState = {
    pointIndex: number;
    axis: Axis;
};

type QueueEntry = {
    key: string;
    cost: number;
};

type RouteContext = {
    width: number;
    height: number;
    obstacles: Rect[];
    occupiedSegments: Segment[];
};

type CanvasSize = {
    width: number;
    height: number;
};

/** Configures SVG arrow geometry, routing penalties, labels, and bundling. */
export type SvgArrowOptions = {
    /** Identifier assigned to the generated SVG marker definition. */
    markerId: string;

    /** Width and height of the arrowhead marker view box. */
    markerSize: number;

    /** Stroke width applied to generated paths. */
    strokeWidth: number;

    /** Font size used for edge labels. */
    labelFontSize: number;

    /** Horizontal label offset used for vertical path segments. */
    labelOffsetX: number;

    /** Vertical label offset used for horizontal path segments. */
    labelOffsetY: number;

    /** Empty space kept between an arrow and a rendered node. */
    obstaclePadding: number;

    /** Length of the short segment leaving/entering a node anchor. */
    endpointClearance: number;

    /** Extra candidate channels around already-routed arrows. */
    arrowSpacing: number;

    /** Cost added whenever a route changes direction. */
    bendPenalty: number;

    /** Cost added when a route crosses an existing arrow. */
    crossingPenalty: number;

    /** Cost per pixel shared with an existing collinear arrow segment. */
    overlapPenalty: number;

    /** Radius used to round orthogonal path corners. Set to 0 for sharp bends. */
    cornerRadius: number;

    /** Horizontal distance from an `if` header to its SVG scope bar. */
    ifScopeOffsetX: number;

    /** Empty horizontal gap between the scope's top arm and condition block. */
    ifScopeHeaderGap: number;

    /** Combine two or more goto edges that have the same target. */
    combineGotoArrows: boolean;

    /** Minimum number of same-target goto edges required to create a bundle. */
    gotoBundleMinimumSize: number;
};

const defaultOptions: SvgArrowOptions = {
    markerId: "diagram-arrow-head",
    markerSize: 8,
    strokeWidth: 1.5,
    labelFontSize: 12,
    labelOffsetX: 8,
    labelOffsetY: -6,
    obstaclePadding: 8,
    endpointClearance: 12,
    arrowSpacing: 8,
    bendPenalty: 24,
    crossingPenalty: 80,
    overlapPenalty: 8,
    cornerRadius: 5,
    ifScopeOffsetX: 18,
    ifScopeHeaderGap: 3,
    combineGotoArrows: true,
    gotoBundleMinimumSize: 2,
};

const svgNamespace = "http://www.w3.org/2000/svg";
const epsilon = 0.001;

/**
 * Clears and redraws SVG `if` scopes and obstacle-avoiding semantic edges.
 *
 * Scope decorations are drawn first so arrows remain visible above them.
 * Edges are routed in semantic priority order. Same-target `goto` edges may
 * share a trunk, depending on the supplied options.
 *
 * Call this function after HTML layout and alignment are complete so DOM
 * rectangles contain their final positions.
 *
 * @param rendered - Rendered diagram containing semantic edges and node boxes.
 * @param options - Overrides for the default routing and drawing options.
 */
export function drawSvgArrows(
    rendered: RenderedDiagram,
    options: Partial<SvgArrowOptions> = {},
): void {
    const actualOptions: SvgArrowOptions = {
        ...defaultOptions,
        ...options,
    };

    const svg = rendered.svgElement;

    clearSvg(svg);
    const canvasSize = resizeSvgToRoot(rendered);

    const defs = createSvgElement("defs");
    defs.appendChild(createArrowMarker(actualOptions));
    svg.appendChild(defs);

    drawIfScopes(rendered, actualOptions);

    const context: RouteContext = {
        width: canvasSize.width,
        height: canvasSize.height,
        obstacles: collectObstacles(rendered, actualOptions.obstaclePadding),
        occupiedSegments: [],
    };

    const orderedEdges = rendered.edges
        .map((edge, index) => ({ edge, index }))
        .sort((first, second) => (
            getRoutingPriority(first.edge.kind)
            - getRoutingPriority(second.edge.kind)
            || first.index - second.index
        ))
        .map((item) => item.edge);

    const gotoBundles = groupGotoEdgesByTarget(orderedEdges);
    const drawnEdges = new Set<RenderEdge>();

    for (const edge of orderedEdges) {
        if (drawnEdges.has(edge)) {
            continue;
        }

        if (edge.kind === "goto" && actualOptions.combineGotoArrows) {
            const bundle = gotoBundles.get(edge.target) ?? [];

            if (bundle.length >= actualOptions.gotoBundleMinimumSize) {
                drawGotoBundle(
                    rendered,
                    bundle,
                    context,
                    actualOptions,
                );

                for (const bundledEdge of bundle) {
                    drawnEdges.add(bundledEdge);
                }

                continue;
            }
        }

        drawEdge(rendered, edge, context, actualOptions);
        drawnEdges.add(edge);
    }
}

/**
 * Draws every structured `if` scope behind the arrow paths.
 *
 * @param rendered - Rendered diagram containing measured scope anchors.
 * @param options - SVG geometry options.
 */
function drawIfScopes(
    rendered: RenderedDiagram,
    options: SvgArrowOptions,
): void {
    for (const scope of rendered.ifScopes) {
        drawIfScope(rendered, scope, options);
    }
}

/**
 * Returns the anchor from which normal control flow leaves an `if` scope.
 *
 * A downward continuation leaves from the bottom-center of the invisible
 * `end if` anchor. A cross-lane continuation leaves from its left-center or
 * right-center, matching the normal edge-anchor rules. When the scope has no
 * continuation edge, the bottom-center anchor is used as a stable fallback.
 *
 * @param rendered - Rendered diagram containing semantic continuation edges.
 * @param scope - Scope whose invisible `end if` anchor is being measured.
 * @param endRect - Rectangle of the invisible `end if` anchor.
 * @returns The exact point where the SVG scope should meet its outgoing edge.
 */
function getIfScopeExitPoint(
    rendered: RenderedDiagram,
    scope: RenderedIfScope,
    endRect: Rect,
): Point {
    const continuation = rendered.edges.find((edge) => (
        edge.source === scope.endElement
        && (
            edge.kind === "flow"
            || edge.kind === "cross-lane-flow"
        )
    ));

    if (!continuation) {
        return {
            x: endRect.centerX,
            y: endRect.bottom,
        };
    }

    const targetRect = getRelativeRect(
        continuation.target,
        rendered.rootElement,
    );

    return getConnection(
        endRect,
        targetRect,
        continuation.kind,
    ).source;
}

/**
 * Draws one bracket-shaped scope from the condition header to the invisible
 * `end if` continuation anchor.
 *
 * The bottom arm terminates at the same anchor point used by the outgoing
 * continuation edge. This keeps downward, leftward, and rightward arrows
 * visually connected to the scope bracket.
 *
 * @param rendered - Rendered diagram containing the SVG overlay.
 * @param scope - Measured HTML anchors defining one `if` scope.
 * @param options - SVG geometry options.
 */
function drawIfScope(
    rendered: RenderedDiagram,
    scope: RenderedIfScope,
    options: SvgArrowOptions,
): void {
    const start = getRelativeRect(scope.startElement, rendered.rootElement);
    const end = getRelativeRect(scope.endElement, rendered.rootElement);
    const exitPoint = getIfScopeExitPoint(rendered, scope, end);

    const barX = Math.max(0, start.left - options.ifScopeOffsetX);
    const topY = start.top;
    const bottomY = Math.max(topY, exitPoint.y);
    const topArmEndX = Math.max(
        barX,
        start.left - options.ifScopeHeaderGap,
    );
    const bottomArmEndX = Math.max(barX, exitPoint.x);

    const path = createSvgElement("path");
    path.setAttribute(
        "d",
        [
            `M ${topArmEndX} ${topY}`,
            `H ${barX}`,
            `V ${bottomY}`,
            `H ${bottomArmEndX}`,
        ].join(" "),
    );
    path.setAttribute("fill", "none");
    path.classList.add("diagram-if-scope");
    path.dataset.laneId = scope.laneId;

    rendered.svgElement.appendChild(path);
}

/** Route the main execution flow before optional loop/reference arrows. */
function getRoutingPriority(kind: EdgeKind): number {
    if (kind === "flow") {
        return 0;
    }

    if (kind === "cross-lane-flow") {
        return 1;
    }

    if (kind === "goto") {
        return 2;
    }

    if (kind === "wait") {
        return 3;
    }

    const neverKind: never = kind;
    throw new Error(`Unknown edge kind: ${neverKind}`);
}

/**
 * Groups `goto` edges by target element for optional shared-trunk routing.
 *
 * @param edges - Edges to group or choose from.
 * @returns A map from target elements to their incoming `goto` edges.
 */
function groupGotoEdgesByTarget(
    edges: RenderEdge[],
): Map<HTMLElement, RenderEdge[]> {
    const groups = new Map<HTMLElement, RenderEdge[]>();

    for (const edge of edges) {
        if (edge.kind !== "goto") {
            continue;
        }

        let group = groups.get(edge.target);

        if (!group) {
            group = [];
            groups.set(edge.target, group);
        }

        group.push(edge);
    }

    return groups;
}

/**
 * Removes all existing children from the SVG arrow layer.
 *
 * @param svg - SVG element to clear or update.
 */
function clearSvg(svg: SVGSVGElement): void {
    while (svg.firstChild) {
        svg.removeChild(svg.firstChild);
    }
}

/**
 * Resizes the SVG overlay to cover the complete diagram root.
 *
 * @param rendered - Rendered diagram being read or updated.
 * @returns The resulting SVG canvas dimensions.
 */
function resizeSvgToRoot(rendered: RenderedDiagram): CanvasSize {
    const root = rendered.rootElement;
    const svg = rendered.svgElement;
    const size: CanvasSize = {
        width: Math.max(root.scrollWidth, root.clientWidth),
        height: Math.max(root.scrollHeight, root.clientHeight),
    };

    svg.setAttribute("width", `${size.width}`);
    svg.setAttribute("height", `${size.height}`);
    svg.setAttribute("viewBox", `0 0 ${size.width} ${size.height}`);

    return size;
}

/**
 * Routes and draws one semantic edge.
 *
 * @param rendered - Rendered diagram being read or updated.
 * @param edge - Semantic edge being routed or drawn.
 * @param context - Current rendering or routing context.
 * @param options - Arrow routing and drawing options.
 */
function drawEdge(
    rendered: RenderedDiagram,
    edge: RenderEdge,
    context: RouteContext,
    options: SvgArrowOptions,
): void {
    const sourceRect = getRelativeRect(edge.source, rendered.rootElement);
    const targetRect = getRelativeRect(edge.target, rendered.rootElement);
    const connection = getConnection(sourceRect, targetRect, edge.kind);

    const route = routeConnection(
        connection,
        context,
        options,
    );

    appendEdgePath(
        rendered,
        edge,
        route,
        options,
        true,
    );

    context.occupiedSegments.push(...pointsToSegments(route));

    if (edge.text !== undefined && edge.text !== "") {
        drawEdgeLabel(rendered, edge, route, options);
    }
}

/**
 * Draw same-target goto edges as a converging tree.
 *
 * One representative edge is routed all the way to the target and owns the
 * only arrowhead. Every other edge stops at a safe join point on that route.
 */
function drawGotoBundle(
    rendered: RenderedDiagram,
    edges: RenderEdge[],
    context: RouteContext,
    options: SvgArrowOptions,
): void {
    const primaryEdge = selectGotoBundlePrimary(rendered, edges);
    const sourceRect = getRelativeRect(
        primaryEdge.source,
        rendered.rootElement,
    );
    const targetRect = getRelativeRect(
        primaryEdge.target,
        rendered.rootElement,
    );
    const primaryConnection = getConnection(
        sourceRect,
        targetRect,
        "goto",
    );
    const sharedRoute = routeConnection(
        primaryConnection,
        context,
        options,
    );

    appendEdgePath(
        rendered,
        primaryEdge,
        sharedRoute,
        options,
        true,
        "diagram-arrow-bundle-trunk",
    );

    context.occupiedSegments.push(...pointsToSegments(sharedRoute));

    if (primaryEdge.text !== undefined && primaryEdge.text !== "") {
        drawEdgeLabel(
            rendered,
            primaryEdge,
            sharedRoute,
            options,
        );
    }

    for (const edge of edges) {
        if (edge === primaryEdge) {
            continue;
        }

        const branchRoute = routeGotoBranchToSharedRoute(
            rendered,
            edge,
            sharedRoute,
            context,
            options,
        );

        if (!branchRoute) {
            // A bundle is a visual optimization. Fall back to an ordinary
            // complete goto edge if no safe join route can be found.
            drawEdge(rendered, edge, context, options);
            continue;
        }

        appendEdgePath(
            rendered,
            edge,
            branchRoute,
            options,
            false,
            "diagram-arrow-bundle-branch",
        );

        context.occupiedSegments.push(...pointsToSegments(branchRoute));
    }
}

/**
 * Selects the edge that will provide the shared trunk of a `goto` bundle.
 *
 * @param rendered - Rendered diagram being read or updated.
 * @param edges - Edges to group or choose from.
 * @returns The edge chosen to form the shared trunk.
 */
function selectGotoBundlePrimary(
    rendered: RenderedDiagram,
    edges: RenderEdge[],
): RenderEdge {
    let selected = edges[0]!;
    let selectedDistance = -1;

    for (const edge of edges) {
        const source = getRelativeRect(edge.source, rendered.rootElement);
        const target = getRelativeRect(edge.target, rendered.rootElement);
        const distance = Math.abs(source.centerX - target.centerX)
            + Math.abs(source.centerY - target.centerY);

        if (distance > selectedDistance) {
            selected = edge;
            selectedDistance = distance;
        }
    }

    return selected;
}

/**
 * Routes one secondary `goto` source to a safe join point on a shared trunk.
 *
 * @param rendered - Rendered diagram being read or updated.
 * @param edge - Semantic edge being routed or drawn.
 * @param sharedRoute - Primary route used as the shared bundle trunk.
 * @param context - Current rendering or routing context.
 * @param options - Arrow routing and drawing options.
 * @returns The branch route, or `undefined` when no safe join can be found.
 */
function routeGotoBranchToSharedRoute(
    rendered: RenderedDiagram,
    edge: RenderEdge,
    sharedRoute: Point[],
    context: RouteContext,
    options: SvgArrowOptions,
): Point[] | undefined {
    const sourceRect = getRelativeRect(edge.source, rendered.rootElement);
    const targetRect = getRelativeRect(edge.target, rendered.rootElement);
    const connection = getConnection(sourceRect, targetRect, "goto");
    const clearance = Math.max(
        options.endpointClearance,
        options.obstaclePadding + 1,
    );
    const sourceLead = createLeadPoint(
        connection.source,
        connection.sourceDirection,
        clearance,
        context,
    );
    const candidates = createSafeJoinCandidates(
        sourceLead,
        sharedRoute,
        context.obstacles,
        options.cornerRadius + options.strokeWidth + 2,
    );

    let bestRoute: Point[] | undefined;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const candidate of candidates) {
        const middle = findOrthogonalRoute(
            sourceLead,
            candidate,
            context,
            options,
        );

        if (!middle) {
            continue;
        }

        const route = simplifyOrthogonalPoints([
            connection.source,
            ...middle,
        ]);
        const score = getRouteGeometryCost(route, options);

        if (score < bestScore) {
            bestRoute = route;
            bestScore = score;
        }
    }

    return bestRoute;
}

/**
 * Join only on straight portions of the shared route. Keeping some distance
 * from segment ends prevents a branch from connecting to the invisible corner
 * point skipped by createRoundedPathData().
 */
function createSafeJoinCandidates(
    source: Point,
    route: Point[],
    obstacles: Rect[],
    endpointInset: number,
): Point[] {
    const candidates: Point[] = [];

    for (const segment of pointsToSegments(route)) {
        const length = manhattanDistance(segment.start, segment.end);

        if (length <= endpointInset * 2 + epsilon) {
            continue;
        }

        let candidate: Point;

        if (isVerticalSegment(segment)) {
            const minimumY = Math.min(segment.start.y, segment.end.y)
                + endpointInset;
            const maximumY = Math.max(segment.start.y, segment.end.y)
                - endpointInset;

            candidate = {
                x: segment.start.x,
                y: clamp(source.y, minimumY, maximumY),
            };
        } else {
            const minimumX = Math.min(segment.start.x, segment.end.x)
                + endpointInset;
            const maximumX = Math.max(segment.start.x, segment.end.x)
                - endpointInset;

            candidate = {
                x: clamp(source.x, minimumX, maximumX),
                y: segment.start.y,
            };
        }

        if (isPointInsideAnyObstacle(candidate, obstacles)) {
            continue;
        }

        if (!candidates.some((point) => pointsEqual(point, candidate))) {
            candidates.push(candidate);
        }
    }

    return candidates;
}

/**
 * Calculates the length-and-bend cost of an orthogonal route.
 *
 * @param route - Orthogonal route represented by ordered points.
 * @param options - Arrow routing and drawing options.
 * @returns The route length plus its bend penalties.
 */
function getRouteGeometryCost(
    route: Point[],
    options: SvgArrowOptions,
): number {
    const segments = pointsToSegments(route);
    let cost = 0;

    for (const segment of segments) {
        cost += manhattanDistance(segment.start, segment.end);
    }

    if (segments.length > 1) {
        cost += (segments.length - 1) * options.bendPenalty;
    }

    return cost;
}

/**
 * Creates and appends an SVG path for an already-routed edge.
 *
 * @param rendered - Rendered diagram being read or updated.
 * @param edge - Semantic edge being routed or drawn.
 * @param route - Orthogonal route represented by ordered points.
 * @param options - Arrow routing and drawing options.
 * @param hasArrowHead - Whether to attach the configured end marker.
 * @param extraClass - Optional additional CSS class for the path.
 */
function appendEdgePath(
    rendered: RenderedDiagram,
    edge: RenderEdge,
    route: Point[],
    options: SvgArrowOptions,
    hasArrowHead: boolean,
    extraClass?: string,
): void {
    const path = createSvgElement("path");

    path.setAttribute(
        "d",
        createRoundedPathData(route, options.cornerRadius),
    );
    path.setAttribute("fill", "none");
    path.setAttribute("stroke-width", `${options.strokeWidth}`);

    if (hasArrowHead) {
        path.setAttribute("marker-end", `url(#${options.markerId})`);
    }

    path.classList.add("diagram-arrow");
    path.classList.add(`diagram-arrow-${safeClassName(edge.kind)}`);

    if (extraClass !== undefined) {
        path.classList.add(extraClass);
    }

    rendered.svgElement.appendChild(path);
}

/**
 * Obstacles are visible rendered nodes, not whole layout rows or lanes.
 * Treating a full-width if-row as an obstacle would make routing impossible.
 * Invisible structural anchors are skipped because they must not force detours.
 */
function collectObstacles(
    rendered: RenderedDiagram,
    padding: number,
): Rect[] {
    const elements = new Set<HTMLElement>();

    for (const node of rendered.nodes.values()) {
        elements.add(node.element);
    }

    const obstacles: Rect[] = [];

    for (const element of elements) {
        if (element.classList.contains("diagram-invisible-anchor")) {
            continue;
        }

        const rect = getRelativeRect(element, rendered.rootElement);

        if (rect.width <= 0 || rect.height <= 0) {
            continue;
        }

        obstacles.push(inflateRect(rect, padding));
    }

    return obstacles;
}

/**
 * Routes a connection between its anchor lead points and assembles the complete path.
 *
 * @param connection - Anchor and lead-direction description to route.
 * @param context - Current rendering or routing context.
 * @param options - Arrow routing and drawing options.
 * @returns The complete route including source and target anchor segments.
 */
function routeConnection(
    connection: Connection,
    context: RouteContext,
    options: SvgArrowOptions,
): Point[] {
    const clearance = Math.max(
        options.endpointClearance,
        options.obstaclePadding + 1,
    );

    const sourceLead = createLeadPoint(
        connection.source,
        connection.sourceDirection,
        clearance,
        context,
    );

    const targetLead = createLeadPoint(
        connection.target,
        connection.targetDirection,
        clearance,
        context,
    );

    const middle = findOrthogonalRoute(
        sourceLead,
        targetLead,
        context,
        options,
    ) ?? createFallbackRoute(
        sourceLead,
        targetLead,
        connection,
        context,
    );

    return simplifyOrthogonalPoints([
        connection.source,
        ...middle,
        connection.target,
    ]);
}

/**
 * Creates a node-exterior lead point while keeping it inside the routing canvas.
 *
 * @param point - Point to move, test, or format.
 * @param direction - Cardinal direction of movement.
 * @param distance - Distance to move or measure along the route.
 * @param context - Current rendering or routing context.
 * @returns The clamped lead point outside the node obstacle.
 */
function createLeadPoint(
    point: Point,
    direction: Direction,
    distance: number,
    context: RouteContext,
): Point {
    const moved = movePoint(point, direction, distance);

    return {
        x: clamp(moved.x, 0, context.width),
        y: clamp(moved.y, 0, context.height),
    };
}

/**
 * Moves a point by a signed distance in one cardinal direction.
 *
 * @param point - Point to move, test, or format.
 * @param direction - Cardinal direction of movement.
 * @param distance - Distance to move or measure along the route.
 * @returns The translated point.
 */
function movePoint(
    point: Point,
    direction: Direction,
    distance: number,
): Point {
    if (direction === "up") {
        return { x: point.x, y: point.y - distance };
    }

    if (direction === "right") {
        return { x: point.x + distance, y: point.y };
    }

    if (direction === "down") {
        return { x: point.x, y: point.y + distance };
    }

    return { x: point.x - distance, y: point.y };
}

/**
 * Build a small rectilinear visibility grid from obstacle boundaries, endpoint
 * coordinates, and channels next to already-routed arrows. Dijkstra then finds
 * the shortest route while penalizing bends, crossings, and shared segments.
 */
function findOrthogonalRoute(
    start: Point,
    end: Point,
    context: RouteContext,
    options: SvgArrowOptions,
): Point[] | undefined {
    if (pointsEqual(start, end)) {
        return [start];
    }

    const xCoordinates: number[] = [0, context.width, start.x, end.x];
    const yCoordinates: number[] = [0, context.height, start.y, end.y];

    for (const obstacle of context.obstacles) {
        xCoordinates.push(obstacle.left, obstacle.right);
        yCoordinates.push(obstacle.top, obstacle.bottom);
    }

    for (const segment of context.occupiedSegments) {
        if (isVerticalSegment(segment)) {
            xCoordinates.push(
                segment.start.x - options.arrowSpacing,
                segment.start.x,
                segment.start.x + options.arrowSpacing,
            );
        }

        if (isHorizontalSegment(segment)) {
            yCoordinates.push(
                segment.start.y - options.arrowSpacing,
                segment.start.y,
                segment.start.y + options.arrowSpacing,
            );
        }
    }

    const xs = uniqueSortedNumbers(
        xCoordinates.map((x) => clamp(x, 0, context.width)),
    );
    const ys = uniqueSortedNumbers(
        yCoordinates.map((y) => clamp(y, 0, context.height)),
    );

    const points: Point[] = [];
    const pointIndexByGrid = new Map<string, number>();

    for (let yi = 0; yi < ys.length; yi++) {
        for (let xi = 0; xi < xs.length; xi++) {
            const point = {
                x: xs[xi]!,
                y: ys[yi]!,
            };

            if (isPointInsideAnyObstacle(point, context.obstacles)) {
                continue;
            }

            const index = points.length;
            points.push(point);
            pointIndexByGrid.set(gridKey(xi, yi), index);
        }
    }

    const startIndex = findPointIndex(points, start);
    const endIndex = findPointIndex(points, end);

    if (startIndex < 0 || endIndex < 0) {
        return undefined;
    }

    const neighbours = createVisibilityNeighbours(
        xs,
        ys,
        pointIndexByGrid,
        points,
        context.obstacles,
    );

    return findLowestCostPath(
        points,
        neighbours,
        startIndex,
        endIndex,
        context.occupiedSegments,
        options,
    );
}

/**
 * Builds orthogonal visibility-graph neighbours for the routing grid.
 *
 * @param xs - Sorted candidate x coordinates for the routing grid.
 * @param ys - Sorted candidate y coordinates for the routing grid.
 * @param pointIndexByGrid - Map from grid coordinates to point indices.
 * @param points - Route or grid points being processed.
 * @param obstacles - Inflated node rectangles that routes must avoid.
 * @returns An adjacency list indexed by routing-grid point.
 */
function createVisibilityNeighbours(
    xs: number[],
    ys: number[],
    pointIndexByGrid: Map<string, number>,
    points: Point[],
    obstacles: Rect[],
): number[][] {
    const neighbours = Array.from(
        { length: points.length },
        () => [] as number[],
    );

    for (let yi = 0; yi < ys.length; yi++) {
        let previousIndex: number | undefined;

        for (let xi = 0; xi < xs.length; xi++) {
            const currentIndex = pointIndexByGrid.get(gridKey(xi, yi));

            if (currentIndex === undefined) {
                previousIndex = undefined;
                continue;
            }

            if (previousIndex !== undefined) {
                addNeighbourIfVisible(
                    neighbours,
                    points,
                    previousIndex,
                    currentIndex,
                    obstacles,
                );
            }

            previousIndex = currentIndex;
        }
    }

    for (let xi = 0; xi < xs.length; xi++) {
        let previousIndex: number | undefined;

        for (let yi = 0; yi < ys.length; yi++) {
            const currentIndex = pointIndexByGrid.get(gridKey(xi, yi));

            if (currentIndex === undefined) {
                previousIndex = undefined;
                continue;
            }

            if (previousIndex !== undefined) {
                addNeighbourIfVisible(
                    neighbours,
                    points,
                    previousIndex,
                    currentIndex,
                    obstacles,
                );
            }

            previousIndex = currentIndex;
        }
    }

    return neighbours;
}

/**
 * Connects two grid points when the segment between them does not cross an obstacle.
 *
 * @param neighbours - Visibility-graph adjacency lists.
 * @param points - Route or grid points being processed.
 * @param firstIndex - Index of the first item or point.
 * @param secondIndex - Index of the second item or point.
 * @param obstacles - Inflated node rectangles that routes must avoid.
 */
function addNeighbourIfVisible(
    neighbours: number[][],
    points: Point[],
    firstIndex: number,
    secondIndex: number,
    obstacles: Rect[],
): void {
    const segment: Segment = {
        start: points[firstIndex]!,
        end: points[secondIndex]!,
    };

    if (segmentIntersectsAnyObstacle(segment, obstacles)) {
        return;
    }

    neighbours[firstIndex]!.push(secondIndex);
    neighbours[secondIndex]!.push(firstIndex);
}

/**
 * Finds the lowest-cost orthogonal route through a visibility graph.
 *
 * @param points - Route or grid points being processed.
 * @param neighbours - Visibility-graph adjacency lists.
 * @param startIndex - Index of the starting point or heap entry.
 * @param endIndex - Index of the destination point.
 * @param occupiedSegments - Segments used by previously routed arrows.
 * @param options - Arrow routing and drawing options.
 * @returns The lowest-cost point sequence, or `undefined` when no path exists.
 */
function findLowestCostPath(
    points: Point[],
    neighbours: number[][],
    startIndex: number,
    endIndex: number,
    occupiedSegments: Segment[],
    options: SvgArrowOptions,
): Point[] | undefined {
    const queue = new MinPriorityQueue();
    const distances = new Map<string, number>();
    const previous = new Map<string, string>();

    const startState: RouteState = {
        pointIndex: startIndex,
        axis: "none",
    };
    const startKey = routeStateKey(startState);

    distances.set(startKey, 0);
    queue.push({ key: startKey, cost: 0 });

    let finalKey: string | undefined;

    while (!queue.isEmpty()) {
        const currentEntry = queue.pop()!;
        const currentCost = distances.get(currentEntry.key);

        if (currentCost === undefined || currentEntry.cost > currentCost + epsilon) {
            continue;
        }

        const currentState = parseRouteStateKey(currentEntry.key);

        if (currentState.pointIndex === endIndex) {
            finalKey = currentEntry.key;
            break;
        }

        const currentPoint = points[currentState.pointIndex]!;

        for (const neighbourIndex of neighbours[currentState.pointIndex]!) {
            const neighbourPoint = points[neighbourIndex]!;
            const segment: Segment = {
                start: currentPoint,
                end: neighbourPoint,
            };
            const nextAxis = getSegmentAxis(segment);

            let stepCost = manhattanDistance(currentPoint, neighbourPoint);

            if (currentState.axis !== "none" && currentState.axis !== nextAxis) {
                stepCost += options.bendPenalty;
            }

            stepCost += getOccupiedSegmentPenalty(
                segment,
                occupiedSegments,
                options,
            );

            const nextState: RouteState = {
                pointIndex: neighbourIndex,
                axis: nextAxis,
            };
            const nextKey = routeStateKey(nextState);
            const nextCost = currentCost + stepCost;
            const knownCost = distances.get(nextKey);

            if (knownCost !== undefined && knownCost <= nextCost + epsilon) {
                continue;
            }

            distances.set(nextKey, nextCost);
            previous.set(nextKey, currentEntry.key);
            queue.push({ key: nextKey, cost: nextCost });
        }
    }

    if (finalKey === undefined) {
        return undefined;
    }

    const pathIndices: number[] = [];
    let currentKey: string | undefined = finalKey;

    while (currentKey !== undefined) {
        const state = parseRouteStateKey(currentKey);
        pathIndices.push(state.pointIndex);
        currentKey = previous.get(currentKey);
    }

    pathIndices.reverse();

    return simplifyOrthogonalPoints(
        pathIndices.map((index) => points[index]!),
    );
}

/**
 * Calculates crossing and overlap penalties against previously routed segments.
 *
 * @param candidate - Candidate segment or point being evaluated.
 * @param occupiedSegments - Segments used by previously routed arrows.
 * @param options - Arrow routing and drawing options.
 * @returns The total crossing and collinear-overlap penalty.
 */
function getOccupiedSegmentPenalty(
    candidate: Segment,
    occupiedSegments: Segment[],
    options: SvgArrowOptions,
): number {
    let penalty = 0;

    for (const occupied of occupiedSegments) {
        const overlapLength = getCollinearOverlapLength(candidate, occupied);

        if (overlapLength > epsilon) {
            penalty += overlapLength * options.overlapPenalty;
            continue;
        }

        if (segmentsCross(candidate, occupied)) {
            penalty += options.crossingPenalty;
        }
    }

    return penalty;
}

/**
 * Returns the overlap length of two collinear orthogonal segments.
 *
 * @param first - First point, segment, number, or interval bound.
 * @param second - Second point, segment, number, or interval bound.
 * @returns The shared length, or `0` when the segments are not collinear.
 */
function getCollinearOverlapLength(
    first: Segment,
    second: Segment,
): number {
    if (isHorizontalSegment(first) && isHorizontalSegment(second)) {
        if (!nearlyEqual(first.start.y, second.start.y)) {
            return 0;
        }

        return intervalOverlapLength(
            Math.min(first.start.x, first.end.x),
            Math.max(first.start.x, first.end.x),
            Math.min(second.start.x, second.end.x),
            Math.max(second.start.x, second.end.x),
        );
    }

    if (isVerticalSegment(first) && isVerticalSegment(second)) {
        if (!nearlyEqual(first.start.x, second.start.x)) {
            return 0;
        }

        return intervalOverlapLength(
            Math.min(first.start.y, first.end.y),
            Math.max(first.start.y, first.end.y),
            Math.min(second.start.y, second.end.y),
            Math.max(second.start.y, second.end.y),
        );
    }

    return 0;
}

/**
 * Determines whether two orthogonal segments cross at an interior point.
 *
 * @param first - First point, segment, number, or interval bound.
 * @param second - Second point, segment, number, or interval bound.
 * @returns Whether the segments cross at an interior point.
 */
function segmentsCross(
    first: Segment,
    second: Segment,
): boolean {
    const horizontal = isHorizontalSegment(first) ? first
        : isHorizontalSegment(second) ? second
            : undefined;
    const vertical = isVerticalSegment(first) ? first
        : isVerticalSegment(second) ? second
            : undefined;

    if (!horizontal || !vertical) {
        return false;
    }

    const horizontalMinX = Math.min(horizontal.start.x, horizontal.end.x);
    const horizontalMaxX = Math.max(horizontal.start.x, horizontal.end.x);
    const verticalMinY = Math.min(vertical.start.y, vertical.end.y);
    const verticalMaxY = Math.max(vertical.start.y, vertical.end.y);

    return vertical.start.x > horizontalMinX + epsilon
        && vertical.start.x < horizontalMaxX - epsilon
        && horizontal.start.y > verticalMinY + epsilon
        && horizontal.start.y < verticalMaxY - epsilon;
}

/**
 * Returns the overlap length of two closed numeric intervals.
 *
 * @param firstMin - Minimum value of the first interval.
 * @param firstMax - Maximum value of the first interval.
 * @param secondMin - Minimum value of the second interval.
 * @param secondMax - Maximum value of the second interval.
 * @returns The interval overlap length.
 */
function intervalOverlapLength(
    firstMin: number,
    firstMax: number,
    secondMin: number,
    secondMax: number,
): number {
    return Math.max(
        0,
        Math.min(firstMax, secondMax) - Math.max(firstMin, secondMin),
    );
}

/**
 * Creates a simple orthogonal route when graph routing cannot find a path.
 *
 * @param start - Starting point of the route.
 * @param end - Ending point of the route.
 * @param connection - Anchor and lead-direction description to route.
 * @param context - Current rendering or routing context.
 * @returns A simplified orthogonal fallback route.
 */
function createFallbackRoute(
    start: Point,
    end: Point,
    connection: Connection,
    context: RouteContext,
): Point[] {
    if (connection.sourceDirection === "left"
        && connection.targetDirection === "left") {
        const channelX = Math.max(
            0,
            Math.min(start.x, end.x) - 16,
        );

        return [
            start,
            { x: channelX, y: start.y },
            { x: channelX, y: end.y },
            end,
        ];
    }

    if (connection.sourceDirection === "right"
        && connection.targetDirection === "right") {
        const channelX = Math.min(
            context.width,
            Math.max(start.x, end.x) + 16,
        );

        return [
            start,
            { x: channelX, y: start.y },
            { x: channelX, y: end.y },
            end,
        ];
    }

    if (connection.sourceDirection === "down"
        && connection.targetDirection === "up") {
        const channelY = (start.y + end.y) / 2;

        return [
            start,
            { x: start.x, y: channelY },
            { x: end.x, y: channelY },
            end,
        ];
    }

    const channelX = (start.x + end.x) / 2;

    return [
        start,
        { x: channelX, y: start.y },
        { x: channelX, y: end.y },
        end,
    ];
}

/**
 * Draws an edge label near the longest route segment.
 *
 * @param rendered - Rendered diagram being read or updated.
 * @param edge - Semantic edge being routed or drawn.
 * @param route - Orthogonal route represented by ordered points.
 * @param options - Arrow routing and drawing options.
 */
function drawEdgeLabel(
    rendered: RenderedDiagram,
    edge: RenderEdge,
    route: Point[],
    options: SvgArrowOptions,
): void {
    const text = createSvgElement("text");
    const labelPoint = getLabelPoint(route, options);

    text.setAttribute("x", `${labelPoint.x}`);
    text.setAttribute("y", `${labelPoint.y}`);
    text.setAttribute("text-anchor", "middle");
    text.setAttribute("dominant-baseline", "middle");
    text.setAttribute("font-size", `${options.labelFontSize}`);

    text.textContent = edge.text!;

    text.classList.add("diagram-arrow-label");
    text.classList.add(`diagram-arrow-label-${safeClassName(edge.kind)}`);

    rendered.svgElement.appendChild(text);
}

/** Place the label on the longest path segment instead of the endpoint midpoint. */
function getLabelPoint(
    route: Point[],
    options: SvgArrowOptions,
): Point {
    const segments = pointsToSegments(route);
    let longest = segments[0];
    let longestLength = -1;

    for (const segment of segments) {
        const length = manhattanDistance(segment.start, segment.end);

        if (length > longestLength) {
            longest = segment;
            longestLength = length;
        }
    }

    if (!longest) {
        return route[0] ?? { x: 0, y: 0 };
    }

    const midpoint = {
        x: (longest.start.x + longest.end.x) / 2,
        y: (longest.start.y + longest.end.y) / 2,
    };

    if (isVerticalSegment(longest)) {
        midpoint.x += options.labelOffsetX;
    } else {
        midpoint.y += options.labelOffsetY;
    }

    return midpoint;
}

/**
 * Selects source and target anchors and lead directions for an edge kind.
 *
 * @param source - Source element, rectangle, point, or segment.
 * @param target - Target element, point, reference, or route endpoint.
 * @param kind - Semantic kind to test or assign.
 * @returns The selected anchor points and their lead directions.
 */
function getConnection(
    source: Rect,
    target: Rect,
    kind: EdgeKind,
): Connection {
    if (kind === "flow") {
        return {
            source: {
                x: source.centerX,
                y: source.bottom,
            },
            target: {
                x: target.centerX,
                y: target.top,
            },
            sourceDirection: "down",
            targetDirection: "up",
        };
    }

    if (kind === "cross-lane-flow") {
        if (target.centerX >= source.centerX) {
            return {
                source: {
                    x: source.right,
                    y: source.centerY,
                },
                target: {
                    x: target.left,
                    y: target.centerY,
                },
                sourceDirection: "right",
                targetDirection: "left",
            };
        }

        return {
            source: {
                x: source.left,
                y: source.centerY,
            },
            target: {
                x: target.right,
                y: target.centerY,
            },
            sourceDirection: "left",
            targetDirection: "right",
        };
    }

    if (kind === "goto") {
        return {
            source: {
                x: source.left,
                y: source.centerY,
            },
            target: {
                x: target.left,
                y: target.centerY,
            },
            sourceDirection: "left",
            targetDirection: "left",
        };
    }

    if (kind === "wait") {
        return {
            source: {
                x: source.right,
                y: source.centerY,
            },
            target: {
                x: target.right,
                y: target.centerY,
            },
            sourceDirection: "right",
            targetDirection: "right",
        };
    }

    const neverKind: never = kind;
    throw new Error(`Unknown edge kind: ${neverKind}`);
}

/**
 * Converts an orthogonal route to SVG path data with optional rounded corners.
 *
 * @param route - Orthogonal route represented by ordered points.
 * @param radius - Requested corner radius.
 * @returns SVG path data for the route.
 */
function createRoundedPathData(
    route: Point[],
    radius: number,
): string {
    const points = simplifyOrthogonalPoints(route);

    if (points.length === 0) {
        return "";
    }

    if (points.length === 1 || radius <= 0) {
        return pointsToPolylinePathData(points);
    }

    const commands: string[] = [
        `M ${formatNumber(points[0]!.x)} ${formatNumber(points[0]!.y)}`,
    ];

    for (let i = 1; i < points.length - 1; i++) {
        const previous = points[i - 1]!;
        const corner = points[i]!;
        const next = points[i + 1]!;

        const previousLength = manhattanDistance(previous, corner);
        const nextLength = manhattanDistance(corner, next);
        const actualRadius = Math.min(
            radius,
            previousLength / 2,
            nextLength / 2,
        );

        if (actualRadius <= epsilon) {
            commands.push(
                `L ${formatNumber(corner.x)} ${formatNumber(corner.y)}`,
            );
            continue;
        }

        const before = pointToward(corner, previous, actualRadius);
        const after = pointToward(corner, next, actualRadius);

        commands.push(
            `L ${formatNumber(before.x)} ${formatNumber(before.y)}`,
        );
        commands.push(
            `Q ${formatNumber(corner.x)} ${formatNumber(corner.y)} ${formatNumber(after.x)} ${formatNumber(after.y)}`,
        );
    }

    const last = points[points.length - 1]!;
    commands.push(`L ${formatNumber(last.x)} ${formatNumber(last.y)}`);

    return commands.join(" ");
}

/**
 * Converts route points to sharp-cornered SVG polyline path data.
 *
 * @param points - Route or grid points being processed.
 * @returns SVG path data using straight line commands.
 */
function pointsToPolylinePathData(points: Point[]): string {
    return points.map((point, index) => {
        const command = index === 0 ? "M" : "L";
        return `${command} ${formatNumber(point.x)} ${formatNumber(point.y)}`;
    }).join(" ");
}

/**
 * Returns a point a specified distance from one point toward another.
 *
 * @param from - Point from which movement begins.
 * @param to - Point toward which movement proceeds.
 * @param distance - Distance to move or measure along the route.
 * @returns The point reached after moving the requested distance.
 */
function pointToward(
    from: Point,
    to: Point,
    distance: number,
): Point {
    const total = manhattanDistance(from, to);

    if (total <= epsilon) {
        return { ...from };
    }

    const ratio = distance / total;

    return {
        x: from.x + (to.x - from.x) * ratio,
        y: from.y + (to.y - from.y) * ratio,
    };
}

/**
 * Removes duplicate points and redundant collinear bends from a route.
 *
 * @param points - Route or grid points being processed.
 * @returns A route without duplicate points or redundant collinear bends.
 */
function simplifyOrthogonalPoints(points: Point[]): Point[] {
    const deduplicated: Point[] = [];

    for (const point of points) {
        const previous = deduplicated[deduplicated.length - 1];

        if (!previous || !pointsEqual(previous, point)) {
            deduplicated.push(point);
        }
    }

    if (deduplicated.length <= 2) {
        return deduplicated;
    }

    const simplified: Point[] = [deduplicated[0]!];

    for (let i = 1; i < deduplicated.length - 1; i++) {
        const previous = simplified[simplified.length - 1]!;
        const current = deduplicated[i]!;
        const next = deduplicated[i + 1]!;

        const sameVerticalLine = nearlyEqual(previous.x, current.x)
            && nearlyEqual(current.x, next.x);
        const sameHorizontalLine = nearlyEqual(previous.y, current.y)
            && nearlyEqual(current.y, next.y);

        if (!sameVerticalLine && !sameHorizontalLine) {
            simplified.push(current);
        }
    }

    simplified.push(deduplicated[deduplicated.length - 1]!);

    return simplified;
}

/**
 * Converts consecutive route points into line segments.
 *
 * @param points - Route or grid points being processed.
 * @returns The non-zero segments formed by consecutive points.
 */
function pointsToSegments(points: Point[]): Segment[] {
    const segments: Segment[] = [];

    for (let i = 1; i < points.length; i++) {
        const start = points[i - 1]!;
        const end = points[i]!;

        if (!pointsEqual(start, end)) {
            segments.push({ start, end });
        }
    }

    return segments;
}

/**
 * Determines whether a segment crosses the interior of any obstacle.
 *
 * @param segment - Orthogonal segment to inspect.
 * @param obstacles - Inflated node rectangles that routes must avoid.
 * @returns Whether the segment crosses at least one obstacle interior.
 */
function segmentIntersectsAnyObstacle(
    segment: Segment,
    obstacles: Rect[],
): boolean {
    return obstacles.some(
        (obstacle) => segmentIntersectsRectInterior(segment, obstacle),
    );
}

/**
 * Touching an inflated rectangle boundary is allowed. Crossing its interior is
 * not. This lets candidate routes run exactly along visibility-grid channels.
 */
function segmentIntersectsRectInterior(
    segment: Segment,
    rect: Rect,
): boolean {
    if (isHorizontalSegment(segment)) {
        const y = segment.start.y;

        if (y <= rect.top + epsilon || y >= rect.bottom - epsilon) {
            return false;
        }

        const minX = Math.min(segment.start.x, segment.end.x);
        const maxX = Math.max(segment.start.x, segment.end.x);

        return maxX > rect.left + epsilon
            && minX < rect.right - epsilon;
    }

    if (isVerticalSegment(segment)) {
        const x = segment.start.x;

        if (x <= rect.left + epsilon || x >= rect.right - epsilon) {
            return false;
        }

        const minY = Math.min(segment.start.y, segment.end.y);
        const maxY = Math.max(segment.start.y, segment.end.y);

        return maxY > rect.top + epsilon
            && minY < rect.bottom - epsilon;
    }

    throw new Error("Arrow routing produced a non-orthogonal segment.");
}

/**
 * Determines whether a point lies inside any obstacle interior.
 *
 * @param point - Point to move, test, or format.
 * @param obstacles - Inflated node rectangles that routes must avoid.
 * @returns Whether the point lies inside at least one obstacle interior.
 */
function isPointInsideAnyObstacle(
    point: Point,
    obstacles: Rect[],
): boolean {
    return obstacles.some((rect) => (
        point.x > rect.left + epsilon
        && point.x < rect.right - epsilon
        && point.y > rect.top + epsilon
        && point.y < rect.bottom - epsilon
    ));
}

/**
 * Determines whether a segment is horizontal.
 *
 * @param segment - Orthogonal segment to inspect.
 * @returns Whether both endpoints have the same y coordinate.
 */
function isHorizontalSegment(segment: Segment): boolean {
    return nearlyEqual(segment.start.y, segment.end.y);
}

/**
 * Determines whether a segment is vertical.
 *
 * @param segment - Orthogonal segment to inspect.
 * @returns Whether both endpoints have the same x coordinate.
 */
function isVerticalSegment(segment: Segment): boolean {
    return nearlyEqual(segment.start.x, segment.end.x);
}

/**
 * Returns the routing axis of an orthogonal segment.
 *
 * @param segment - Orthogonal segment to inspect.
 * @returns The segment axis, or `none` for a zero-length segment.
 */
function getSegmentAxis(segment: Segment): Axis {
    if (isHorizontalSegment(segment)) {
        return "horizontal";
    }

    if (isVerticalSegment(segment)) {
        return "vertical";
    }

    throw new Error("Expected an orthogonal segment.");
}

/**
 * Measures an HTML element relative to the diagram root.
 *
 * @param element - HTML element to inspect or modify.
 * @param root - Diagram root used as the coordinate origin.
 * @returns The measured rectangle in diagram-root coordinates.
 */
function getRelativeRect(
    element: HTMLElement,
    root: HTMLElement,
): Rect {
    const elementRect = element.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();

    const left = elementRect.left - rootRect.left + root.scrollLeft;
    const top = elementRect.top - rootRect.top + root.scrollTop;
    const right = left + elementRect.width;
    const bottom = top + elementRect.height;

    return {
        left,
        top,
        right,
        bottom,
        width: elementRect.width,
        height: elementRect.height,
        centerX: left + elementRect.width / 2,
        centerY: top + elementRect.height / 2,
    };
}

/**
 * Expands a rectangle equally in every direction.
 *
 * @param rect - Rectangle to inspect or expand.
 * @param padding - Amount added around each side of the rectangle.
 * @returns The expanded rectangle.
 */
function inflateRect(rect: Rect, padding: number): Rect {
    const left = rect.left - padding;
    const top = rect.top - padding;
    const right = rect.right + padding;
    const bottom = rect.bottom + padding;

    return {
        left,
        top,
        right,
        bottom,
        width: right - left,
        height: bottom - top,
        centerX: (left + right) / 2,
        centerY: (top + bottom) / 2,
    };
}

/**
 * Finds a point in an array using tolerance-aware coordinate equality.
 *
 * @param points - Route or grid points being processed.
 * @param target - Target element, point, reference, or route endpoint.
 * @returns The matching index, or `-1` when the point is absent.
 */
function findPointIndex(points: Point[], target: Point): number {
    return points.findIndex((point) => pointsEqual(point, target));
}

/**
 * Sorts numbers and removes values equal within routing tolerance.
 *
 * @param values - Numeric values to sort and deduplicate.
 * @returns Ascending values with tolerance-equivalent entries removed.
 */
function uniqueSortedNumbers(values: number[]): number[] {
    const sorted = [...values].sort((a, b) => a - b);
    const result: number[] = [];

    for (const value of sorted) {
        const previous = result[result.length - 1];

        if (previous === undefined || !nearlyEqual(previous, value)) {
            result.push(value);
        }
    }

    return result;
}

/**
 * Calculates the Manhattan distance between two points.
 *
 * @param first - First point, segment, number, or interval bound.
 * @param second - Second point, segment, number, or interval bound.
 * @returns The sum of the absolute horizontal and vertical distances.
 */
function manhattanDistance(first: Point, second: Point): number {
    return Math.abs(first.x - second.x) + Math.abs(first.y - second.y);
}

/**
 * Determines whether two points are equal within routing tolerance.
 *
 * @param first - First point, segment, number, or interval bound.
 * @param second - Second point, segment, number, or interval bound.
 * @returns Whether both coordinates are equal within tolerance.
 */
function pointsEqual(first: Point, second: Point): boolean {
    return nearlyEqual(first.x, second.x)
        && nearlyEqual(first.y, second.y);
}

/**
 * Determines whether two numbers are equal within routing tolerance.
 *
 * @param first - First point, segment, number, or interval bound.
 * @param second - Second point, segment, number, or interval bound.
 * @returns Whether the values differ by no more than the routing tolerance.
 */
function nearlyEqual(first: number, second: number): boolean {
    return Math.abs(first - second) <= epsilon;
}

/**
 * Constrains a number to an inclusive range.
 *
 * @param value - Value to parse, format, or constrain.
 * @param minimum - Inclusive lower bound.
 * @param maximum - Inclusive upper bound.
 * @returns The value constrained to the supplied range.
 */
function clamp(value: number, minimum: number, maximum: number): number {
    return Math.min(maximum, Math.max(minimum, value));
}

/**
 * Creates a stable map key for one routing-grid coordinate.
 *
 * @param xIndex - Horizontal routing-grid index.
 * @param yIndex - Vertical routing-grid index.
 * @returns A stable key in `xIndex,yIndex` form.
 */
function gridKey(xIndex: number, yIndex: number): string {
    return `${xIndex},${yIndex}`;
}

/**
 * Serializes a route-search state to a map key.
 *
 * @param state - Route-search state to serialize.
 * @returns A serialized route-search state.
 */
function routeStateKey(state: RouteState): string {
    return `${state.pointIndex}|${state.axis}`;
}

/**
 * Parses a serialized route-search state.
 *
 * @param key - Serialized route-search state.
 * @returns The reconstructed route-search state.
 */
function parseRouteStateKey(key: string): RouteState {
    const separator = key.indexOf("|");
    const pointIndex = Number.parseInt(key.slice(0, separator), 10);
    const axis = key.slice(separator + 1) as Axis;

    return {
        pointIndex,
        axis,
    };
}

/**
 * Formats a coordinate for compact SVG path output.
 *
 * @param value - Value to parse, format, or constrain.
 * @returns A compact decimal string suitable for SVG path data.
 */
function formatNumber(value: number): string {
    return Number(value.toFixed(2)).toString();
}

/**
 * Creates the SVG marker definition used for arrowheads.
 *
 * @param options - Arrow routing and drawing options.
 * @returns The configured SVG marker element.
 */
function createArrowMarker(
    options: SvgArrowOptions,
): SVGMarkerElement {
    const marker = createSvgElement("marker") as SVGMarkerElement;

    marker.setAttribute("id", options.markerId);
    marker.setAttribute("markerWidth", `${options.markerSize}`);
    marker.setAttribute("markerHeight", `${options.markerSize}`);
    marker.setAttribute("refX", `${options.markerSize}`);
    marker.setAttribute("refY", `${options.markerSize / 2}`);
    marker.setAttribute("orient", "auto");
    marker.setAttribute("markerUnits", "strokeWidth");
    marker.setAttribute(
        "viewBox",
        `0 0 ${options.markerSize} ${options.markerSize}`,
    );

    const path = createSvgElement("path");
    path.setAttribute(
        "d",
        `M 0 0 L ${options.markerSize} ${options.markerSize / 2} L 0 ${options.markerSize} z`,
    );

    marker.appendChild(path);

    return marker;
}

/**
 * Creates a strongly typed element in the SVG namespace.
 *
 * @typeParam K - SVG element key used to infer the return type.
 * @param tagName - SVG tag name to create.
 * @returns An SVG element whose type corresponds to the supplied tag name.
 */
function createSvgElement<K extends keyof SVGElementTagNameMap>(
    tagName: K,
): SVGElementTagNameMap[K] {
    return document.createElementNS(
        svgNamespace,
        tagName,
    );
}

/**
 * Converts arbitrary text into a safe CSS class-name fragment.
 *
 * @param text - Text to display, parse, or sanitize.
 * @returns A CSS-safe class-name fragment.
 */
function safeClassName(text: string): string {
    return text.replace(/[^A-Za-z0-9_-]/g, "_");
}

/** Minimal binary-heap priority queue used by the route search. */
class MinPriorityQueue {
    private readonly items: QueueEntry[] = [];

    /**
     * Determines whether the priority queue contains no entries.
     *
     * @returns Whether the queue contains no entries.
     */
    public isEmpty(): boolean {
        return this.items.length === 0;
    }

    /**
     * Adds an entry to the priority queue.
     *
     * @param entry - Priority-queue entry to insert.
     */
    public push(entry: QueueEntry): void {
        this.items.push(entry);
        this.bubbleUp(this.items.length - 1);
    }

    /**
     * Removes and returns the lowest-cost priority-queue entry.
     *
     * @returns The lowest-cost entry, or `undefined` when the queue is empty.
     */
    public pop(): QueueEntry | undefined {
        if (this.items.length === 0) {
            return undefined;
        }

        const first = this.items[0]!;
        const last = this.items.pop()!;

        if (this.items.length > 0) {
            this.items[0] = last;
            this.bubbleDown(0);
        }

        return first;
    }

    /**
     * Restores heap order by moving an entry toward the root.
     *
     * @param startIndex - Index of the starting point or heap entry.
     */
    private bubbleUp(startIndex: number): void {
        let index = startIndex;

        while (index > 0) {
            const parentIndex = Math.floor((index - 1) / 2);

            if (this.items[parentIndex]!.cost <= this.items[index]!.cost) {
                return;
            }

            this.swap(parentIndex, index);
            index = parentIndex;
        }
    }

    /**
     * Restores heap order by moving an entry toward the leaves.
     *
     * @param startIndex - Index of the starting point or heap entry.
     */
    private bubbleDown(startIndex: number): void {
        let index = startIndex;

        while (true) {
            const leftIndex = index * 2 + 1;
            const rightIndex = leftIndex + 1;
            let smallestIndex = index;

            if (leftIndex < this.items.length
                && this.items[leftIndex]!.cost < this.items[smallestIndex]!.cost) {
                smallestIndex = leftIndex;
            }

            if (rightIndex < this.items.length
                && this.items[rightIndex]!.cost < this.items[smallestIndex]!.cost) {
                smallestIndex = rightIndex;
            }

            if (smallestIndex === index) {
                return;
            }

            this.swap(index, smallestIndex);
            index = smallestIndex;
        }
    }

    /**
     * Exchanges two entries in the priority-queue storage array.
     *
     * @param firstIndex - Index of the first item or point.
     * @param secondIndex - Index of the second item or point.
     */
    private swap(firstIndex: number, secondIndex: number): void {
        const temporary = this.items[firstIndex]!;
        this.items[firstIndex] = this.items[secondIndex]!;
        this.items[secondIndex] = temporary;
    }
}
