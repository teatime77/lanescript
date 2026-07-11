import { resolveAlignments } from "./alignments.js";
import { HtmlDiagramRenderer } from "./html_renderer.js";
import { DiagramParser } from "./parser.js";
import { drawSvgArrows } from "./svg_arrows.js";

export let isStaticServer: boolean;
export let urlOrigin : string;
export let urlBase : string;
export let urlPathName : string;
export let urlHome : string;
export let urlHash : string;
export let urlParams : Map<string, string>;

export class MyError extends Error {
}

export function msg(text:string){
    console.log(text);
}

export function assert(ok:boolean){
    if(!ok){
        throw new MyError();
    }
}

export function parseURL(is_static_server : boolean): [string, string, Map<string, string>] {
    isStaticServer = is_static_server;

    msg(`url:${window.location.href}`);
    const url = document.location.href;
    const parser = new URL(url);
    urlOrigin = parser.origin;
    urlPathName = parser.pathname;
    assert(parser.origin + parser.pathname + parser.hash + parser.search == url);

    const k = parser.pathname.lastIndexOf("/");
    assert(k != -1);
    urlBase = urlOrigin + parser.pathname.substring(0, k);
    urlHash = parser.hash;
    msg(`origin:${urlOrigin} pathname:${urlPathName} hash:${urlHash} url-base: ${urlBase} `)

    const queryString = parser.search.substring(1);
    const queries = queryString.split("&");

    urlParams = new Map<string, string>();
    queries.forEach(query => {
        const [key, value] = query.split("=");
        urlParams.set(decodeURIComponent(key!), decodeURIComponent(value!));
    });

    if(isStaticServer){
        urlHome = urlOrigin + urlPathName;
    }
    else{
        urlHome = urlOrigin + "/";
    }

    return [ urlOrigin, parser.pathname, urlParams];
}

export async function fetchText(url: string) {
    let url2 = url.startsWith("http") ? url : `${urlHome}${url}`;

    const response = await fetch(url2);
    if(response.ok){
        const data = await response.text();

        return data;
    }
    else{
        throw new MyError(`fetch text:[${url == url2 ? url : url+"/"+url2}] ${response.statusText}`);
    }
}

document.addEventListener('DOMContentLoaded', async (event: Event) => {
    parseURL(true);
    const text = await fetchText("data/operation.txt");

    const parser = new DiagramParser();
    const result = parser.parse(text);

    const mount = document.getElementById("diagram")!;

    const renderer = new HtmlDiagramRenderer();
    const rendered = renderer.render(result, mount);

    console.log("alignments", rendered.alignments.length);
    console.log("result.document.statements.length", result.document.statements.length);
    console.log("rendered.orderedElementsByDocument.length", rendered.orderedElementsByDocument.length);
    console.log("rendered.alignments.length", rendered.alignments.length);

    for (const edge of rendered.edges) {
        if(![ "flow", "cross-thread-flow", "goto", "wait", "branch-join", "if-false", ].includes(edge.kind) ){
            console.log(edge.kind, edge.source.id, "->", edge.target.id, edge.text ?? "");
        }
    }

    // requestAnimationFrame(() => {
    //     resolveAlignments(rendered);
    //     drawSvgArrows(rendered);
    // });
    setTimeout(()=>{
        resolveAlignments(rendered);
        drawSvgArrows(rendered, {
            combineGotoArrows: true,
            gotoBundleMinimumSize: 2,
        });
    }, 300);
    // requestAnimationFrame(() => {
    //     resolveAlignments(rendered);

    //     // Later:
    //     // drawSvgArrows(rendered);
    // });

});