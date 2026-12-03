/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/

// This tool creates an npm package for each schema.  Released schemas should be 
// published with the latest tag and beta schemas are released with the next tag.  
// Use the option --skipBetaPackages to generate only released packages.
// Use the option --alwaysGen to generate packages even if they are already published. 
//    NOTE: Does not create beta packages for already released schemas or generate packages that do not meet publish criteria
// Use the option --scope to set the npm scope of the packages and of the "already published" lookups (default @bentley).
// Use the option --excludeUnused to skip schemas located in an 'Unused' directory.
// Use the option --mode to select normal (default), bootstrap-stage or bootstrap-release generation. The bootstrap modes
//    are one-time steps for seeding a new npm scope and require --candidates <pathToCandidatesJson>.
// Usage:
// node generatePackages.js --template <pathToPackageJsonTemplate> --outDir <pathToDirectoryToBuildPackages> --inventory <pathToSchemaInventory> --skipList <pathToSchemaSkipList> [--skipBetaPackages] [--alwaysGen] [--scope <scope>] [--excludeUnused] [--mode <mode> --candidates <pathToCandidatesJson>]
// Example:
//    node ./tools/packages/generatePackages.js --inventory ./SchemaInventory.json --skipList ./ignoreSchemaList.json --outDir ./packageOut --template ./tools/packages/package.json.template

"use strict";
const argv = require("yargs").argv;
const fs = require("fs");
const pkgGen = require('./packageGeneration.js');

// Makes the script crash on unhandled rejections instead of silently
// ignoring them. In the future, promise rejections that are not handled will
// terminate the Node.js process with a non-zero exit code.
process.on("unhandledRejection", err => {
  throw err;
});

const options = {
  scope: argv.scope,
  excludeUnused: undefined !== argv.excludeUnused,
  mode: argv.mode,
  candidates: argv.candidates ? JSON.parse(fs.readFileSync(argv.candidates, "utf8")).schemas : undefined,
};

pkgGen.createPackages(argv.inventory, argv.skipList, argv.outDir, argv.template, undefined !== argv.skipBetaPackages, undefined !== argv.alwaysGen, options);
