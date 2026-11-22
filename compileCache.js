/** Overrides _compile, exposing hooks, which can be used to modify compilation,
 *      and then caches that result.
 */

let handledExtensions = [".ts", ".tsx", ".less", ".mjs"];

const Module = eval("require")("module");
const fs = require("fs");

const path = require("path");

const crypto = require("crypto");
const vm = require("vm");

const { atomicWrite } = require("./atomicIO");
const { pathExists, noteFileCreated, noteDirectoryCreated } = require("./dirListingCache");
const { isTransformedPackage } = require("./compileFixESM");

function sha256(contents) {
    return crypto.createHash("sha256").update(contents).digest("hex");
}

let lastTime = 0;
function nextTime() {
    let time = Date.now();
    if (time <= lastTime) {
        // NOTE: We SHOULD really add epsilon, but... this is a lot easier, and is close enough,
        //  as times will never have too large of a magnitude.
        time = lastTime + 0.01;
    }
    lastTime = time;
    return time;
}

function ensureFolder(folderPath) {
    if (!pathExists(folderPath)) {
        ensureFolder(path.dirname(folderPath));
        try {
            fs.mkdirSync(folderPath);
        } catch (e) {
            // A bit of a hack, but... should work
            if (!e.message.includes("EEXIST")) {
                throw e;
            }
        }
        noteDirectoryCreated(folderPath);
    }
}

function getCacheFileLocation(filePath) {
    let folderPath = path.dirname(filePath);
    folderPath = folderPath.replace(/\\/g, "/");
    if (!folderPath.endsWith("/")) {
        folderPath += "/";
    }
    let subPath = filePath.slice(folderPath.length);
    let fullPath = folderPath + "dist/" + subPath + ".cache";
    ensureFolder(path.dirname(fullPath));
    return fullPath;
}

let compileTransformCallbacks = [];

/*
    {
        // Inserts as the first transform (instead of the last).
        first?: boolean;
        matches: RegexExp[];
        callback: (contents, sourcePath, Module) => string;
    }
*/
function compileTransform2(config) {
    if (config.first) {
        compileTransformCallbacks.unshift(config);
    } else {
        compileTransformCallbacks.push(config);
    }
}
module.exports.compileTransform2 = compileTransform2;

module.exports.compileTransform = function (transform) {
    compileTransform2({
        matches: [/./],
        transform,
    });
};
module.exports.compileTransformBefore = function (transform) {
    compileTransform2({
        early: true,
        matches: [/./],
        transform,
    });
};
module.exports.addAdditionalExtensions = function (extensions) {
    extensions = extensions.map(x => {
        if (!x.startsWith(".")) {
            x = "." + x;
        }
        return x;
    });
    handledExtensions.push(...extensions);
    handledExtensions = [...new Set(handledExtensions)];
    for (let extension of extensions) {
        require.extensions[extension] = require.extensions[".js"];
    }
};
module.exports.transformAdditionalExtensions = module.exports.addAdditionalExtensions;

function updateContents() {
    try {
        let stats = fs.statSync(this.filename);
        if (stats.isDirectory()) {
            console.warn(`Skipping reloading contents, the file appears to be a directory now ${this.filename}`);
        }
    } catch {
        console.warn(`Skipping reloading contents, the file cannot be found ${this.filename}`);
        return;
    }
    let contents = fs.readFileSync(this.filename).toString();
    updateContentsWithContents(this, contents);
}
function updateContentsWithContents(module, contents) {
    let realPath = module.filename;
    realPath = realPath.replace(/\\/g, "/");
    let curPath = module.filename;

    // "\r" messes up src sourcemaps
    contents = contents.replaceAll("\r\n", "\n");
    module.sourceSHA256 = sha256(contents);

    let moduleFileName = "";
    if (realPath.includes("/node_modules/")) {
        moduleFileName = realPath.split("/node_modules/")[1].split("/")[0];
    }

    let applyTransforms = handledExtensions.some((x) => realPath.endsWith(x));
    if (isTransformedPackage(moduleFileName)) {
        applyTransforms = true;
        // Force a .tsx extension, so it is compiled as typescript
        realPath = realPath.split(".").slice(0, -1).join(".") + ".tsx";
    }
    if (applyTransforms) {
        // Handle default imports so we can import like `import preact from "preact"`
        //  (which is valid if allowSyntheticDefaultImports is set in tsconfig.json),
        //  and the import will work fine. This syntax is a bit easier to right, and
        //  you they can always set allowSyntheticDefaultImports to find all cases that use it,
        //  and remove those.
        module.__importStar = (x) => x;
        module.__importDefault = (x) => (x.default ? x : { default: x });
        // Allow any code using the default typescript "__importDefault" implementation
        //  to work correctly with our exports.
        module.exports.default = module.exports;
        let cachedContents = undefined;

        let cachePath = undefined;
        let cachingEnabled = true;
        if (module.filename.endsWith(".less")) {
            cachingEnabled = false;
        }
        let inputHash = "";
        if (cachingEnabled) {
            const compileTransformHash = JSON.stringify(
                []
                    .concat(
                        compileTransformCallbacks.map((x) => ({
                            codeToString: x.transform.toString(),
                            matches: x.matches.map((x) => x.toString()),
                            additionalCacheKey: x.additionalCacheKey,
                        }))
                    )
                    .concat(_compile.toString())
                    .concat(updateContentsWithContents.toString())
                    .concat(updateContents.toString())
            );

            inputHash = sha256(JSON.stringify({ contents, compileTransformHash }));
            cachePath = getCacheFileLocation(curPath);

            if (pathExists(cachePath)) {
                try {
                    cachedContents = fs.readFileSync(cachePath, "utf8");
                } catch { }
            }

            // If the .ts file contains the hash to begin with, the hash would change,
            //  so this actually shouldn't be able to be wrong without a hash collision.
            if (cachedContents && !cachedContents.includes(inputHash)) {
                cachedContents = undefined;
            }
        }

        module.compileCacheInfo = { fromCache: cachedContents !== undefined, cachePath, inputHash };

        if (cachedContents !== undefined) {
            contents = cachedContents;
        } else {
            for (let { transform, matches } of compileTransformCallbacks) {
                if (!matches.some((x) => x.test(realPath))) continue;
                contents = transform(contents, realPath, module);
            }

            if (cachePath) {
                contents += `\n /* _JS_SOURCE_HASH = "${inputHash}"; */`;
                atomicWrite(cachePath, contents);
                noteFileCreated(cachePath);
            }
        }
    }

    module.moduleContents = contents;
    module.size = contents.length;
    module.version = (module.version || 0) + 1;
}

const g = new Function("return this");

function dumpSyntaxErrorContents(module, error) {
    if (error.typenodeSyntaxDumpPath) return;
    let contents = module.moduleContents;
    try {
        new vm.Script("(function () {" + contents + "\n})");
        return;
    } catch { }
    try {
        let info = module.compileCacheInfo || {};
        let dumpPath = module.filename + "." + process.pid + "." + Date.now() + ".syntaxerror";
        fs.writeFileSync(dumpPath, contents);
        error.typenodeSyntaxDumpPath = dumpPath;
        let cacheNow = "no cache path";
        if (info.cachePath) {
            try {
                let stat = fs.statSync(info.cachePath);
                let onDisk = fs.readFileSync(info.cachePath, "utf8");
                cacheNow = `size ${stat.size}, mtime ${stat.mtime.toISOString()}, identical to failing contents ${onDisk === contents}, contains expected hash ${onDisk.includes(info.inputHash)}`;
            } catch (e) {
                cacheNow = `unreadable (${e.stack})`;
            }
        }
        console.error(`[pid ${process.pid}] typenode: compiled output of ${module.filename} has a syntax error. Contents from cache ${info.fromCache}, expected hash ${info.inputHash}, source sha256 ${module.sourceSHA256}, length ${contents.length}, lines ${contents.split("\n").length}, time ${new Date().toISOString()}. Failing contents saved to ${dumpPath}. Cache file ${info.cachePath} now: ${cacheNow}`);
    } catch (e) {
        console.error(`[pid ${process.pid}] typenode: failed to save syntax error contents for ${module.filename}`, e.stack);
    }
}

const baseCompile = Module.prototype._compile;
const _compile = (Module.prototype._compile = function (contents, curPath) {
    this.updateContents = updateContents;

    updateContentsWithContents(this, contents);

    this.evalStartTime = nextTime();
    // Reset evalEndTime, for hot reloading.
    this.evalEndTime = undefined;
    try {
        return baseCompile.call(this, this.moduleContents, curPath);
    } catch (e) {
        if (e instanceof SyntaxError) {
            dumpSyntaxErrorContents(this, e);
        }
        throw e;
    } finally {
        this.evalEndTime = nextTime();
    }

    // Random text to force a compile cache update (due to changing side-effects
    //  that aren't track in a hash): 2
});
