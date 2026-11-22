const fs = require("fs");
const path = require("path");
const Module = require("module");
const { getKind, realPath, clearListings, KIND_FILE, KIND_DIRECTORY } = require("./dirListingCache");

const DISABLE_ARG = "--nofastresolve";
const DISABLING_NODE_FLAGS = ["--preserve-symlinks", "--loader", "--experimental-loader", "--permission"];
const EXPORTS_PATTERN = /^((?:@[^/\\%]+\/)?[^./\\%][^/\\%]*)(\/.*)?$/;
const TRAILING_DOT_SEGMENT = /(?:^|\/)\.\.?$/;
const INVALID_PACKAGE_JSON = Symbol("invalidPackageJson");
const USE_NODE_LOADER = Symbol("useNodeLoader");

const nodeFindPath = Module._findPath;
const nodeResolveFilename = Module._resolveFilename;
const nodeJsExtension = Module._extensions[".js"];
const typeScriptStripping = !!process.features.typescript;

let packageJsons = new Map();
let exportsResolutions = new Map();
let loadHooksRegistered = false;

function clearCaches() {
    clearListings();
    packageJsons = new Map();
    exportsResolutions = new Map();
}

function readPackageJson(jsonPath) {
    let key = path.resolve(jsonPath);
    if (packageJsons.has(key)) return packageJsons.get(key);
    let data = undefined;
    if (getKind(key) === KIND_FILE) {
        try {
            data = JSON.parse(fs.readFileSync(key, "utf8"));
        } catch {
            data = INVALID_PACKAGE_JSON;
        }
        if (typeof data !== "object" || data === null) {
            data = INVALID_PACKAGE_JSON;
        }
    }
    packageJsons.set(key, data);
    return data;
}

function findParentPackageJson(checkPath) {
    let rootSeparatorIndex = checkPath.indexOf(path.sep);
    let separatorIndex;
    do {
        separatorIndex = checkPath.lastIndexOf(path.sep);
        checkPath = checkPath.slice(0, separatorIndex);
        if (checkPath.endsWith(path.sep + "node_modules")) return undefined;
        let candidate = checkPath + path.sep + "package.json";
        if (getKind(candidate) === KIND_FILE) return candidate;
    } while (separatorIndex > rootSeparatorIndex);
    return undefined;
}

function isRelative(request) {
    return request === "." || request === ".." || request.startsWith("./") || request.startsWith("../") || request.startsWith("..\\") || (process.platform === "win32" && request.startsWith(".\\"));
}

function hasTrailingSlash(request) {
    return request.endsWith("/") || TRAILING_DOT_SEGMENT.test(request);
}

function tryFile(requestPath) {
    if (getKind(requestPath) !== KIND_FILE) return undefined;
    return realPath(requestPath);
}

function tryExtensions(basePath, extensions) {
    for (let extension of extensions) {
        let filename = tryFile(basePath + extension);
        if (filename) return filename;
    }
    return false;
}

function tryPackage(requestPath, extensions, originalPath) {
    let pjsonPath = path.resolve(requestPath, "package.json");
    let pkg = readPackageJson(pjsonPath);
    let main = typeof pkg?.main === "string" ? pkg.main : undefined;
    if (!main) {
        return tryExtensions(path.resolve(requestPath, "index"), extensions);
    }
    let filename = path.resolve(requestPath, main);
    let actual = tryFile(filename) || tryExtensions(filename, extensions) || tryExtensions(path.resolve(filename, "index"), extensions);
    if (actual === false) {
        actual = tryExtensions(path.resolve(requestPath, "index"), extensions);
        if (!actual) {
            let error = new Error(`Cannot find module '${filename}'. Please verify that the package.json has a valid "main" entry`);
            error.code = "MODULE_NOT_FOUND";
            error.path = pjsonPath;
            error.requestPath = originalPath;
            throw error;
        }
        process.emitWarning(`Invalid 'main' field in '${pjsonPath}' of '${main}'. Please either fix that or report it to the module author`, "DeprecationWarning", "DEP0128");
    }
    return actual;
}

function needsNodeForSearchPath(curPath, basePath, request, absoluteRequest) {
    let match = !absoluteRequest && EXPORTS_PATTERN.exec(request);
    if (match) {
        let pkg = readPackageJson(path.resolve(curPath, match[1], "package.json"));
        if (pkg === INVALID_PACKAGE_JSON || (pkg !== undefined && pkg.exports != null)) return true;
    }
    return getKind(basePath) === KIND_DIRECTORY && readPackageJson(path.resolve(basePath, "package.json")) === INVALID_PACKAGE_JSON;
}

function resolveSearchPathWithNode(request, curPath, isMain, conditions) {
    let key = request + "\x00" + curPath;
    if (conditions === undefined && exportsResolutions.has(key)) return exportsResolutions.get(key);
    let resolved = nodeFindPath.call(Module, request, [curPath], isMain, conditions);
    if (conditions === undefined && resolved) {
        exportsResolutions.set(key, resolved);
    }
    return resolved;
}

function searchListings(request, searchPaths, isMain, conditions, absoluteRequest) {
    let trailingSlash = hasTrailingSlash(request);
    let insidePath = !(isRelative(request) && path.normalize(request).startsWith(".."));
    let extensions = Object.keys(Module._extensions);
    for (let curPath of searchPaths) {
        if (insidePath && curPath && getKind(curPath) !== KIND_DIRECTORY) continue;
        let basePath = path.resolve(curPath, request);
        if (needsNodeForSearchPath(curPath, basePath, request, absoluteRequest)) {
            let resolved = resolveSearchPathWithNode(request, curPath, isMain, conditions);
            if (resolved) return { filename: resolved, cacheable: false };
            continue;
        }
        let kind = getKind(basePath);
        let filename;
        if (!trailingSlash) {
            filename = (kind === KIND_FILE && realPath(basePath)) || tryExtensions(basePath, extensions);
        }
        if (!filename && kind === KIND_DIRECTORY) {
            filename = tryPackage(basePath, extensions, request);
        }
        if (filename) return { filename, cacheable: true };
    }
    return undefined;
}

function fastFindPath(request, paths, isMain, conditions) {
    let absoluteRequest = path.isAbsolute(request);
    if (!absoluteRequest && (!paths || paths.length === 0)) return false;
    let searchPaths = absoluteRequest ? [""] : paths;
    let cacheKey = request + "\x00" + searchPaths.join("\x00");
    let cached = Module._pathCache[cacheKey];
    if (cached) return cached;
    let found = searchListings(request, searchPaths, isMain, conditions, absoluteRequest);
    if (found) {
        if (found.cacheable) {
            Module._pathCache[cacheKey] = found.filename;
        }
        return found.filename;
    }
    let nodeFound = nodeFindPath.call(this, request, paths, isMain, conditions);
    if (nodeFound) {
        console.warn(`[pid ${process.pid}] typenode fast resolve: cached directory listings did not find ${JSON.stringify(request)} in ${JSON.stringify(searchPaths)}, but Node resolved it to ${nodeFound} (at ${new Date().toISOString()}). Clearing the listing cache.`);
        clearCaches();
    }
    return nodeFound;
}

function getSelfParentPath(parent) {
    if (!parent) return undefined;
    if (parent.filename) return parent.filename;
    if (parent.id !== "<repl>" && parent.id !== "internal/preload") return undefined;
    try {
        return process.cwd() + path.sep;
    } catch {
        return undefined;
    }
}

function selfReferenceNeedsNode(request, parent) {
    let parentPath = getSelfParentPath(parent);
    let jsonPath = parentPath && findParentPackageJson(parentPath);
    if (!jsonPath) return false;
    let pkg = readPackageJson(jsonPath);
    if (pkg === INVALID_PACKAGE_JSON) return true;
    if (pkg === undefined || pkg.exports == null || pkg.name == null) return false;
    return request === pkg.name || request.startsWith(pkg.name + "/");
}

function fastResolveFilename(request, parent, isMain, options) {
    let hasOptions = typeof options === "object" && options !== null;
    if (hasOptions || Module.isBuiltin(request) || request[0] === "#" || selfReferenceNeedsNode(request, parent)) {
        return nodeResolveFilename.call(this, request, parent, isMain, options);
    }
    let filename = Module._findPath(request, Module._resolveLookupPaths(request, parent), isMain);
    if (filename) return filename;
    return nodeResolveFilename.call(this, request, parent, isMain, options);
}

function getNearestPackageType(filename) {
    let jsonPath = findParentPackageJson(filename);
    if (!jsonPath) return undefined;
    let pkg = readPackageJson(jsonPath);
    if (pkg === INVALID_PACKAGE_JSON) return USE_NODE_LOADER;
    return pkg && pkg.type;
}

function getFormat(filename) {
    if (filename.endsWith(".cjs")) return "commonjs";
    if (filename.endsWith(".mjs")) return USE_NODE_LOADER;
    if (filename.endsWith(".js")) {
        let type = getNearestPackageType(filename);
        if (type === USE_NODE_LOADER || type === "module") return USE_NODE_LOADER;
        return type === "commonjs" ? "commonjs" : undefined;
    }
    if (!typeScriptStripping) return undefined;
    if (filename.endsWith(".mts") || filename.endsWith(".cts")) return USE_NODE_LOADER;
    if (filename.endsWith(".ts")) {
        let type = getNearestPackageType(filename);
        if (type === USE_NODE_LOADER || type === "module") return USE_NODE_LOADER;
        return type === "commonjs" ? "commonjs-typescript" : "typescript";
    }
    return undefined;
}

function fastJsExtension(module, filename) {
    let format = getFormat(filename);
    if (format === USE_NODE_LOADER || loadHooksRegistered) {
        return nodeJsExtension.call(this, module, filename);
    }
    module._compile(fs.readFileSync(filename, "utf8"), filename, format);
}

function findDisablingFlag() {
    let nodeFlags = [...process.execArgv, ...(process.env.NODE_OPTIONS || "").split(/\s+/)];
    return nodeFlags.find(flag => DISABLING_NODE_FLAGS.some(x => flag.startsWith(x)));
}

module.exports.installFastResolve = function installFastResolve() {
    if (process.argv.includes(DISABLE_ARG)) {
        console.warn(`[pid ${process.pid}] typenode fast resolve disabled by ${DISABLE_ARG}, using Node's module resolution`);
        return;
    }
    let disablingFlag = findDisablingFlag();
    if (disablingFlag) {
        console.warn(`[pid ${process.pid}] typenode fast resolve disabled because Node was started with ${disablingFlag}, which changes module resolution in ways it does not mirror`);
        return;
    }
    Module._findPath = fastFindPath;
    Module._resolveFilename = fastResolveFilename;
    Module._extensions[".js"] = fastJsExtension;
    let nodeRegisterHooks = Module.registerHooks;
    if (nodeRegisterHooks) {
        Module.registerHooks = function () {
            if (!loadHooksRegistered) {
                console.warn(`[pid ${process.pid}] typenode fast resolve: module.registerHooks was called, so .js files now load through Node's loader`);
            }
            loadHooksRegistered = true;
            return nodeRegisterHooks.apply(this, arguments);
        };
    }
};
