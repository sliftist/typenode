const fs = require("fs");
const path = require("path");

const KIND_FILE = 0;
const KIND_DIRECTORY = 1;
const KIND_MISSING = -1;
const caseInsensitive = process.platform === "win32";
const SHARED_STATE_KEY = Symbol.for("typenode.dirListingCache");

const state = globalThis[SHARED_STATE_KEY] || (globalThis[SHARED_STATE_KEY] = { listings: new Map(), linkTargets: new Map() });

function normalizeKey(value) {
    return caseInsensitive ? value.toLowerCase() : value;
}

function statKind(target) {
    let stats;
    try {
        stats = fs.statSync(target, { throwIfNoEntry: false });
    } catch {
        return KIND_MISSING;
    }
    if (!stats) return KIND_MISSING;
    return stats.isDirectory() ? KIND_DIRECTORY : KIND_FILE;
}

function readEntries(dir) {
    let dirents;
    try {
        dirents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return undefined;
    }
    let entries = new Map();
    for (let dirent of dirents) {
        let isLink = dirent.isSymbolicLink();
        let kind = undefined;
        if (!isLink && dirent.isDirectory()) {
            kind = KIND_DIRECTORY;
        } else if (!isLink && dirent.isFile()) {
            kind = KIND_FILE;
        }
        entries.set(normalizeKey(dirent.name), { name: dirent.name, kind, isLink });
    }
    return entries;
}

function getEntries(resolvedDir) {
    let key = normalizeKey(resolvedDir);
    if (state.listings.has(key)) return state.listings.get(key);
    let entries = undefined;
    if (path.dirname(resolvedDir) === resolvedDir || getResolvedKind(resolvedDir) === KIND_DIRECTORY) {
        entries = readEntries(resolvedDir);
    }
    state.listings.set(key, entries);
    return entries;
}

function getEntry(resolvedPath) {
    let parent = path.dirname(resolvedPath);
    if (parent === resolvedPath) return undefined;
    let entries = getEntries(parent);
    return entries && entries.get(normalizeKey(path.basename(resolvedPath)));
}

function getResolvedKind(resolvedPath) {
    if (path.dirname(resolvedPath) === resolvedPath) return statKind(resolvedPath);
    let entry = getEntry(resolvedPath);
    if (!entry) return KIND_MISSING;
    if (entry.kind === undefined) {
        entry.kind = statKind(resolvedPath);
    }
    return entry.kind;
}

function getKind(target) {
    return getResolvedKind(path.resolve(target));
}

function resolveLink(linkPath) {
    let key = normalizeKey(linkPath);
    let target = state.linkTargets.get(key);
    if (target === undefined) {
        target = fs.realpathSync(linkPath);
        state.linkTargets.set(key, target);
    }
    return target;
}

function realPath(target) {
    let resolved = path.resolve(target);
    let index = path.parse(resolved).root.length;
    while (index < resolved.length) {
        let next = resolved.indexOf(path.sep, index);
        if (next < 0) {
            next = resolved.length;
        }
        let prefix = resolved.slice(0, next);
        let entry = getEntry(prefix);
        if (entry && entry.isLink) {
            return realPath(resolveLink(prefix) + resolved.slice(next));
        }
        index = next + 1;
    }
    return resolved;
}

function noteCreated(target, kind) {
    let resolved = path.resolve(target);
    let parentKey = normalizeKey(path.dirname(resolved));
    let entries = state.listings.get(parentKey);
    if (!entries) {
        state.listings.delete(parentKey);
        return;
    }
    let name = path.basename(resolved);
    entries.set(normalizeKey(name), { name, kind, isLink: false });
}

module.exports.KIND_FILE = KIND_FILE;
module.exports.KIND_DIRECTORY = KIND_DIRECTORY;
module.exports.getKind = getKind;
module.exports.realPath = realPath;

module.exports.pathExists = function pathExists(target) {
    return getKind(target) !== KIND_MISSING;
};

module.exports.getDirNames = function getDirNames(dir) {
    let entries = getEntries(path.resolve(dir));
    return entries && [...entries.values()].map(x => x.name);
};

module.exports.noteFileCreated = function noteFileCreated(target) {
    noteCreated(target, KIND_FILE);
};

module.exports.noteDirectoryCreated = function noteDirectoryCreated(target) {
    noteCreated(target, KIND_DIRECTORY);
    state.listings.delete(normalizeKey(path.resolve(target)));
};

module.exports.clearListings = function clearListings() {
    state.listings = new Map();
    state.linkTargets = new Map();
};
