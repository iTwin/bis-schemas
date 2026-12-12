/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

"use strict";

const fs = require("fs");
const path = require("path");
const child_process = require('child_process');
const createSchemaJson = require("./schemaJsonCreator").createSchemaJson;

function parseVersionString(versionString, time) {
  const match = versionString.match(/(?<read>\d+)\.(?<write>\d+)\.(?<patch>\d+)((-dev|-beta)\.(?<betaVersion>\d+))?/);
  if (match) {
    const parsed = {
      read: parseInt(match.groups.read, 10).toString(), 
      write: parseInt(match.groups.write, 10).toString(), 
      patch: parseInt(match.groups.patch, 10).toString(),
      isBeta: !!match.groups.betaVersion,
      beta: !match.groups.betaVersion ? '0' : match.groups.betaVersion,
      time: new Date(time)
    };
    return parsed;
  }
  return undefined;
}

function versionToNumber(version) {
  return(version.read * 1000000) + (version.write * 10000) + (version.patch * 100) + +version.beta;
}

function parseNpmOutputAndSort(npmOutput) {
  let publishedVersions = [];
  for (const [v,time] of Object.entries(npmOutput)) {
    const pv = parseVersionString(v, time);
    if (pv) publishedVersions.push(pv);
    }
  return publishedVersions.sort((a, b) => (versionToNumber(b) - versionToNumber(a)));
}

function getPublishBlackList() {
  const fullPath = path.resolve(__dirname, "publishBlackList.json")
  if (!fs.existsSync(fullPath))
    return;

  let rawdata = fs.readFileSync(fullPath);
  let schemas = JSON.parse(rawdata);
  schemas.forEach(element => {if (element.allowInternal === undefined) {element.allowInternal = false};});
  return schemas;
}

function isBlackListed(schema, blackList) {
  if (!blackList)
    return false;

  const matches = blackList.filter((s) => s.name === schema.name);
  if (matches.length === 0)
    return false;

  const match = matches.find((s) => s.version === "*" || !schema.version || s.version === schema.version);
  if (!match)
    return false;

  return !match.allowInternal;
}

/**
 * Checks whether a specific schema version is on the skip list (ignoreSchemaList.json).
 * An entry with version "*" skips every version of the schema, otherwise only the
 * matching version is skipped. Mirrors `excludeSchema` in the validation tools.
 * @param schema Schema info entry from the inventory
 * @param skipList Parsed contents of the skip list
 * @returns true if this schema version should not be packaged
 */
function isInSkipList(schema, skipList) {
  if (!skipList)
    return false;

  const matches = skipList.filter((s) => s.name === schema.name);
  if (matches.length === 0)
    return false;

  return matches.some((s) => s.version === "*" || !schema.version || s.version === schema.version);
}

function getPublishedSchemas (packageName) {
  let npmOutput = {};
  try {
    npmOutput = JSON.parse(child_process.execSync(`npm view ${packageName} time --json`, {stdio:['inherit']}));
  } catch (e) {
    if (!e.message.includes("E404")) {
      throw e;
    }
    console.log(`Found no packages with name ${packageName}`);
  }
  return parseNpmOutputAndSort(npmOutput);
}

function formatPackageVersion(versionInfo) {
  return `${versionInfo.read}.${versionInfo.write}.${versionInfo.patch}${versionInfo.isBeta ? "-dev." + versionInfo.beta : ""}`;
}

/**
 * Generate the remarks file path
 * @param schemaPath Schema XML path
 * @returns Remarks file path
 */
function getRemarksFilePath(schemaPath) {
  let remarksFile = "";
  let remarksFileDir = "";
  const schemaFile = path.basename(schemaPath);
  const schemaDir = path.dirname(schemaPath);
  
  if (schemaDir.endsWith("Released")) {
    remarksFile = schemaFile.replace(/\.\d+\.\d+\.\d+\.ecschema\.xml$/, ".remarks.md");;
    remarksFileDir = path.dirname(schemaDir);
  }
  else {
    remarksFile = schemaFile.replace(".ecschema.xml", ".remarks.md");
    remarksFileDir = schemaDir;
  }

  const remarksFilePath = path.join(remarksFileDir, remarksFile);
  return remarksFilePath;
}

/**
 * Gets the media files information from a remarks file
 * @param remarkFile Remarks file path
 * @returns List of media files
 */
function getMediaFromRemarksFile(remarkFile) {
  let mediaFiles = [];
  const content = fs.readFileSync(remarkFile, 'utf8');
  const mediaPattern = /\(((?:\.\/)?media\/[^\s)]+)\)/g;
  let rawData = content.match(mediaPattern);

  if (rawData)
    mediaFiles = rawData.map(x => x.replace(/^\((\.\/|\.\\)?(media\/[^\s)]+)\)$/, '$2'));

  return mediaFiles;
}

/**
 * Resolves a relative media reference against a base directory and verifies that the
 * resulting path stays inside `<baseDir>/media`.
 * Returns undefined when the reference is absolute, contains traversal segments, or otherwise escapes the media directory.
 * @param baseDir Trusted base directory (remarks file directory or package directory)
 * @param item Media reference extracted from the remarks file (e.g. "media/Shapes/image.png")
 * @returns Resolved absolute path, or undefined if the reference is not allowed
 */
function resolveContainedMediaPath(baseDir, item) {
  // Reject absolute paths and any explicit traversal segment, regardless of separator style.
  if (path.isAbsolute(item) || path.win32.isAbsolute(item) || /(^|[\\/])\.\.([\\/]|$)/.test(item))
    return undefined;

  const mediaRoot = path.resolve(baseDir, "media");
  const resolved = path.resolve(baseDir, item);
  const relative = path.relative(mediaRoot, resolved);

  // Must be strictly inside the media root (not the root itself, not a sibling, not another drive).
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative))
    return undefined;

  return resolved;
}

/**
 * Verifies that no existing component of `target` below `baseDir` is a symlink or junction.
 * @param baseDir Directory the media path was resolved against
 * @param target Resolved absolute path
 * @param item Original media reference, used for the error reporting
 * @throws Error if a link is found
 */
function assertNoSymlinkInPath(baseDir, target, item) {
  let current = path.resolve(baseDir);
  for (const segment of path.relative(current, target).split(path.sep)) {
    current = path.join(current, segment);
    let stats;
    try {
      stats = fs.lstatSync(current);
    } catch (e) {
      if (e.code === "ENOENT")
        return; // Nothing further exists, so no further links are possible.
      throw e;
    }
    if (stats.isSymbolicLink())
      throw new Error(`Invalid media reference '${item}': '${current}' is a symbolic link. Symbolic links are not allowed.`);
  }
}

/**
 * Add the remarks file and the relevant media files to the package.
 *
 * Every media reference in the remarks file must resolve to a location inside the `media/`
 * directory next to the remarks file (source) and inside the `media/` directory of the package
 * (destination).
 * A reference that escapes either directory (e.g. `media/../../secret.txt`) is a aborts package generation with an error.
 *
 * @param schemaInfo Object containing schema information from the inventory
 * @param packageDir Schema package directory
 * @throws Error if a media reference resolves outside of the allowed media directories or uses a symbolic link
 */
function addDocsToPackage(schemaInfo, packageDir) {
  const remarkFile = getRemarksFilePath(schemaInfo.path)
  assertNoSymlinkInPath(path.dirname(remarkFile), remarkFile, path.basename(remarkFile));
  if (fs.existsSync(remarkFile)) {
    const pkgRemarksPath = path.join(packageDir, `${schemaInfo.name}.remarks.md`)
    assertNoSymlinkInPath(packageDir, pkgRemarksPath, path.basename(pkgRemarksPath));
    fs.copyFileSync(remarkFile, pkgRemarksPath);

    const media = getMediaFromRemarksFile(remarkFile);
    if (media.length != 0) {
      const remarkFileDir = path.dirname(remarkFile);
      for (const item of media) {
        const mediaFileSrc = resolveContainedMediaPath(remarkFileDir, item);
        const mediaFileDest = resolveContainedMediaPath(packageDir, item);
        if (mediaFileSrc === undefined || mediaFileDest === undefined) {
          throw new Error(`Invalid media reference '${item}' in ${remarkFile}: media paths must stay inside the 'media' directory next to the remarks file. Package generation aborted for ${schemaInfo.name}.`);
        }

        // Reject links before touching the filesystem: copyFileSync follows them.
        assertNoSymlinkInPath(remarkFileDir, mediaFileSrc, item);
        assertNoSymlinkInPath(packageDir, mediaFileDest, item);

        if (fs.existsSync(mediaFileSrc)) {
          const mediaFileDestDir = path.dirname(mediaFileDest);
          if (!fs.existsSync(mediaFileDestDir)) {
            fs.mkdirSync(mediaFileDestDir, { recursive: true });
          }
          fs.copyFileSync(mediaFileSrc, mediaFileDest);
        } else {
          // Fail instead of skipping: a published package cannot be reverted, so a missing media file would permanently ship a broken image.
          throw new Error(`Invalid media reference '${item}' in ${remarkFile}: media file '${mediaFileSrc}' does not exist. Package generation aborted for ${schemaInfo.name}.`);
        }
      }
    }
  }
}

function writeLicenseAndReadme(packageDir, packageName) {
  const pkgLicense = path.join(packageDir, "LICENSE.md");
  fs.copyFileSync(path.resolve("./tools/packages/LICENSE.md"), pkgLicense);
  const readmeText = fs.readFileSync(path.resolve("./tools/packages/README.md.template"), 'utf8');
  var updatedReadme = readmeText.replace(/{package-name}/g, packageName)
  fs.writeFileSync(path.join(packageDir, "README.md"), updatedReadme);
}

async function buildPackage(outPath, packageJsonTemplate, versionInfo, schemaInfo) {
  console.log (`Building package ${versionInfo.packageName}.${versionInfo.packageVersion} for file ${schemaInfo.path}`);
  const packageDir = path.join(outPath, `${schemaInfo.name}.${versionInfo.packageVersion}`);
  if (!fs.existsSync(packageDir)) fs.mkdirSync(packageDir, {recursive: true});

  const pkgJson = packageJsonTemplate.replace('${PACKAGE_NAME}', versionInfo.packageName)
                                     .replace(/\${DOMAIN_NAME}/g, schemaInfo.name)
                                     .replace('${PACKAGE_VERSION}', versionInfo.packageVersion);

  fs.writeFileSync(path.join(packageDir, "package.json"), pkgJson);
  const schemaFileName = `${schemaInfo.name}.ecschema.xml`;
  fs.copyFileSync(schemaInfo.path, path.join(packageDir, schemaFileName));
  addDocsToPackage(schemaInfo, packageDir);

  // create json schema
  await createSchemaJson(schemaInfo, packageDir);

  writeLicenseAndReadme(packageDir, versionInfo.packageName);
}

function getReleaseVersion(schemaInfo, publishedVersions, alwaysGen) {
  const versionInfo = parseVersionString(schemaInfo.version);
  const matchingPublishedVersion = publishedVersions.find((pub) => 
    !pub.isBeta && versionInfo.read === pub.read && versionInfo.write === pub.write && versionInfo.patch === pub.patch);

  versionInfo.needToPublish = undefined === matchingPublishedVersion || alwaysGen;
  if (!versionInfo.needToPublish)
    console.log(`Found matching released package for ${schemaInfo.name}.${schemaInfo.version}, skipping package generation`);
  return versionInfo;
}

function getNextBetaVersion(schemaInfo, publishedVersions, alwaysGen) {
  const versionInfo = parseVersionString(schemaInfo.version);
  const latestPublishedBeta = publishedVersions.find((pub) => 
    pub.isBeta && versionInfo.read === pub.read && versionInfo.write === pub.write && versionInfo.patch === pub.patch);
  
  const matchingPublishedVersion = publishedVersions.find((pub) => 
    !pub.isBeta && versionInfo.read === pub.read && versionInfo.write === pub.write && versionInfo.patch === pub.patch);
  if (undefined !== matchingPublishedVersion) {
    console.log(`Found released version of ${schemaInfo.name}.${schemaInfo.version}, skipping beta package generation.`);
    versionInfo.needToPublish = false;
  } else if (undefined === latestPublishedBeta) {
    console.log (`Did not find any already published versions of ${schemaInfo.name}.${schemaInfo.version}.  Publishing -dev.1`)
    versionInfo.isBeta = true;
    versionInfo.beta = 1;
    versionInfo.needToPublish = true;
  } else {
    versionInfo.isBeta = true;
    versionInfo.beta = parseInt(latestPublishedBeta.beta) + 1;
    const gitModTime = new Date (child_process.spawnSync(`git`,[`log`, `-1`, `--format=%cI`, schemaInfo.path], {encoding: 'utf8'}).stdout.trimRight());
    versionInfo.needToPublish = gitModTime > latestPublishedBeta.time || alwaysGen;
    console.log(`Found beta version ${latestPublishedBeta.beta} for ${schemaInfo.name}.${schemaInfo.version}.  Local version changed ${gitModTime}, package published ${latestPublishedBeta.time}, ${versionInfo.needToPublish? "generating package": "skipping package generation"}.`)
  }
  return versionInfo;
}

function shouldPublish(schemaInfo, versionInfo) {
  if(schemaInfo.released) {
    // verify sha1 actually matches what is in the inventory
    if (schemaInfo.sha1 === undefined || schemaInfo.sha1 === null || schemaInfo.sha1 === "" || schemaInfo.sha1.length != 40) {
      console.log ("Sha1 not valid.");
      return false;
    }
    if (!/yes/i.test(schemaInfo.approved)) {
      console.log("Schema not marked as approved");
      return false;
    }
    if (versionInfo.isBeta) {
      console.log("version info says schema is beta but schema info says it should be released as non-beta");
      return false;
    }
  return true;
  }
  
  if (!versionInfo.isBeta) {
    console.log("version info says schema is not beta but schema info says it should released as beta");
    return false;
  }
  return true;
}

function resolveVersionInfo(schemaInfo, schemaInfoList, publishedVersions, skipBetaPackages, alwaysGen) {
  let versionInfo = {needToPublish: false};
  // if released check npm for package, build if does not exist
  if (schemaInfo.released) {
    versionInfo = getReleaseVersion(schemaInfo, publishedVersions, alwaysGen);
  } else if (!skipBetaPackages) {
    versionInfo = getNextBetaVersion(schemaInfo, publishedVersions, alwaysGen);
    // Even if needToPublish is true don't publish beta package if it's also in the released folder
    const released = schemaInfoList.find((info) => info.name === schemaInfo.name && info.version === schemaInfo.version && info.released === true);
    if (versionInfo.needToPublish)
      versionInfo.needToPublish = undefined === released;
  }
 return versionInfo;
}

const DEFAULT_SCOPE = "@bentley";
const MODES = ["normal", "bootstrap-stage", "bootstrap-release"];

/**
 * Builds the npm package name for a schema, e.g. ("@itwin", "BisCore") => "@itwin/bis-core-schema".
 */
function getPackageName(scope, schemaName) {
  const formattedName = schemaName.replace(/([a-z]|[0-9]+D{0,1})([A-Z])/g, '$1-$2').toLowerCase();
  return `${scope}/${formattedName}-schema`;
}

/**
 * True if the inventory entry's file lives under an "Unused" directory (e.g. Domains/<category>/Unused/...).
 * Handles both '\' (as stored in SchemaInventory.json) and '/' separators.
 */
function isUnused(schemaInfo) {
  return !!schemaInfo.path && /(^|[\\/])Unused([\\/]|$)/.test(schemaInfo.path);
}

function compareSchemaVersions(a, b) {
  return versionToNumber(parseVersionString(a.version)) - versionToNumber(parseVersionString(b.version));
}

/**
 * Decides which versions of a single schema to package in one of the one-time bootstrap modes used to
 * seed a new npm scope. `schemaInfos` must already exclude entries without a path, skipped or blacklisted entries.
 *
 * bootstrap-stage (staged with a token, so the packages exist before trusted publishing is configured):
 *   - Each WIP schema gets a beta, even when the WIP version matches an already released version.
 *   - A schema with no WIP schema instead gets only its earliest publishable released version.
 * bootstrap-release (trusted publishing):
 *   - Every released version not yet published.
 *   - A schema with no released versions gets a new beta (next -dev.N) for each WIP schema.
 *
 * @returns Array of { schemaInfo, versionInfo } that need packages, all passing shouldPublish.
 */
function planBootstrapVersions(mode, schemaInfos, publishedVersions) {
  const released = schemaInfos.filter((s) => s.released && shouldPublish(s, { isBeta: false })).sort(compareSchemaVersions);
  const wip = schemaInfos.filter((s) => !s.released);
  const planned = [];
  const add = (schemaInfo, versionInfo) => {
    if (versionInfo.needToPublish && shouldPublish(schemaInfo, versionInfo))
      planned.push({ schemaInfo, versionInfo });
  };

  if (mode === "bootstrap-stage") {
    if (wip.length === 0) {
      if (released.length > 0)
        add(released[0], getReleaseVersion(released[0], publishedVersions, false));
    } else {
      for (const schemaInfo of wip)
        add(schemaInfo, getNextBetaVersion(schemaInfo, publishedVersions, false));
    }
  } else if (mode === "bootstrap-release") {
    for (const schemaInfo of released)
      add(schemaInfo, getReleaseVersion(schemaInfo, publishedVersions, false));
    if (released.length === 0) {
      for (const schemaInfo of wip)
        add(schemaInfo, getNextBetaVersion(schemaInfo, publishedVersions, true));
    }
  } else {
    throw new Error(`Unsupported bootstrap mode '${mode}'`);
  }
  return planned;
}

/**
 * @param options.scope npm scope for the generated packages and for the "already published" lookups (default "@bentley").
 * @param options.excludeUnused Skip every schema that has an entry under an "Unused" directory.
 * @param options.mode "normal" (default), "bootstrap-stage" or "bootstrap-release". See planBootstrapVersions.
 */
async function createPackages(inventoryPath, skipListPath, outDir, packageTemplatePath, skipBetaPackages, alwaysGen, options = {}) {
  const scope = options.scope || DEFAULT_SCOPE;
  const mode = options.mode || "normal";
  if (!MODES.includes(mode))
    throw new Error(`Unknown mode '${mode}'. Expected one of: ${MODES.join(", ")}`);

  console.log(`Generating packages for scope ${scope} in ${mode} mode`);
  if (skipBetaPackages) console.log("Skipping beta packages because the '--skipBetaPackages' flag is set");

  // Always create the package output directory so we have something to publish.
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, {recursive: true});

  const schemaInventory = JSON.parse(fs.readFileSync(inventoryPath));
  if (null === schemaInventory || undefined == schemaInventory)
    throw Error (`Could not load schema invetory file from '${inventoryPath}'`);
  
  const packageJsonTemplate = fs.readFileSync(packageTemplatePath, { encoding: 'utf8' });
  const skipList = skipListPath ? JSON.parse(fs.readFileSync(skipListPath, { encoding: 'utf8' })) : [];
  const publishBlackList = getPublishBlackList();

  for (const [name, schemaInfoList] of Object.entries(schemaInventory)) {
    // If every version of this schema is skipped ("*"), avoid the npm lookup entirely.
    if (skipList.some((s) => s.name === name && s.version === "*")) {
      console.log(`Skipping all versions of ${name} because it is on the skip list`);
      continue;
    }

    if (options.excludeUnused && schemaInfoList.some(isUnused)) {
      console.log(`Skipping all versions of ${name} because it is in an 'Unused' directory`);
      continue;
    }

    const schemaPkgeName = getPackageName(scope, name);
    console.log(`Looking for packages published with the name ${schemaPkgeName} for schema ${name}`);
    const publishedVersions = getPublishedSchemas(schemaPkgeName);

    if (mode !== "normal") {
      const eligible = schemaInfoList.filter((schemaInfo) => {
        if (!schemaInfo.path || isInSkipList(schemaInfo, skipList) || isBlackListed(schemaInfo, publishBlackList)) {
          console.log(`Skipping ${schemaInfo.name}.${schemaInfo.version} because it has no path, is on the skip list or is blacklisted.`);
          return false;
        }
        return true;
      });
      for (const { schemaInfo, versionInfo } of planBootstrapVersions(mode, eligible, publishedVersions)) {
        versionInfo.packageName = schemaPkgeName;
        versionInfo.packageVersion = formatPackageVersion(versionInfo);
        await buildPackage(outDir, packageJsonTemplate, versionInfo, schemaInfo);
      }
      continue;
    }

    for (const schemaInfo of schemaInfoList) {
      if(!schemaInfo.path) {
        console.log(`Skipping ${schemaInfo.name}.${schemaInfo.version} because entry has no path defined.`);
        continue;
      }

      if (isInSkipList(schemaInfo, skipList)) {
        console.log(`Skipping ${schemaInfo.name}.${schemaInfo.version} because it is on the skip list`);
        continue;
      }

      if (isBlackListed(schemaInfo, publishBlackList)) {
        console.log(`Skipping ${schemaInfo.name}.${schemaInfo.version} because it has been blacklisted for publishing.`);
        continue;
      }

      let versionInfo = resolveVersionInfo(schemaInfo, schemaInfoList, publishedVersions, skipBetaPackages, alwaysGen);

      if (versionInfo.needToPublish) {
        if(false === shouldPublish(schemaInfo, versionInfo)) {
          console.log(`Skipping package generation for ${schemaInfo.name}.${schemaInfo.version} because it is not valid.`);
          continue;
        }
        versionInfo.packageName = schemaPkgeName;
        versionInfo.packageVersion = formatPackageVersion(versionInfo);
        await buildPackage(outDir, packageJsonTemplate, versionInfo, schemaInfo);      }

      await createLocalizationPackages(outDir, schemaPkgeName, schemaInfo, schemaInfoList, skipBetaPackages, alwaysGen);
    }
  }
}

function buildLocalizationPackage(outPath, versionInfo, schemaInfo, localization) {
  console.log(`Building localization package ${versionInfo.packageName}.${versionInfo.packageVersion} for file ${localization.path}`);
  const packageDir = path.join(outPath, `${schemaInfo.name}.${localization.locale}.${versionInfo.packageVersion}`);
  if (!fs.existsSync(packageDir)) fs.mkdirSync(packageDir, {recursive: true});

  const localeFileName = `${schemaInfo.name}.${localization.locale}.json`;
  fs.copyFileSync(localization.path, path.join(packageDir, localeFileName));

  const pkgJson = {
    name: versionInfo.packageName,
    license: "MIT",
    version: versionInfo.packageVersion,
    homepage: "https://www.itwinjs.org/",
    repository: { type: "git", url: "https://github.com/iTwin/bis-schemas" },
    keywords: ["Bentley", "BIS", "iModel"],
    description: `${schemaInfo.name} BIS Domain localization (${localization.locale})`,
    author: { name: "Bentley Systems, Inc.", url: "http://www.bentley.com" },
    exports: { [`./${localeFileName}`]: `./${localeFileName}` },
  };
  fs.writeFileSync(path.join(packageDir, "package.json"), JSON.stringify(pkgJson, null, 2));

  writeLicenseAndReadme(packageDir, versionInfo.packageName);
}

function createLocalizationPackages(outDir, schemaPkgeName, schemaInfo, schemaInfoList, skipBetaPackages, alwaysGen) {
  if (!schemaInfo.localizations || schemaInfo.localizations.length === 0)
    return;

  if (schemaInfo.released && !/yes/i.test(schemaInfo.approved)) {
    console.log(`Skipping localizations for ${schemaInfo.name}.${schemaInfo.version} because this schema is not approved.`);
    return;
  }

  for (const localization of schemaInfo.localizations) {
    const localePackageName = `${schemaPkgeName}-${localization.locale.toLowerCase()}`;
    console.log(`Looking for packages published with the name ${localePackageName} for ${schemaInfo.name}.${localization.locale}`);
    const localePublishedVersions = getPublishedSchemas(localePackageName);

    const localeSchemaInfo = { ...schemaInfo, path: localization.path };
    const localeVersionInfo = resolveVersionInfo(localeSchemaInfo, schemaInfoList, localePublishedVersions, skipBetaPackages, alwaysGen);

    if (!localeVersionInfo.needToPublish)
      continue;

    localeVersionInfo.packageName = localePackageName;
    localeVersionInfo.packageVersion = formatPackageVersion(localeVersionInfo);
    buildLocalizationPackage(outDir, localeVersionInfo, schemaInfo, localization);
  }
}

module.exports = {parseNpmOutputAndSort, formatPackageVersion, createPackages, shouldPublish, parseVersionString, addDocsToPackage, buildLocalizationPackage, createLocalizationPackages, getPackageName, isUnused, planBootstrapVersions};
