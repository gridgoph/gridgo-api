// Capture the v1 baseline from a checkout's own code (see add-products-v1-calls.js):
//   node tests/fixtures/add-products-v1-capture.mjs <checkout dir> > tests/fixtures/add-products-v1-baseline.json
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { v1Answers } from "./add-products-v1-calls.js";

const root = resolve(process.argv[2] || ".");
const load = (path) => import(pathToFileURL(resolve(root, path)).href);
const reschedule = await load("tests/fixtures/reschedule.js");
const modules = {
  ...reschedule,
  ...(await load("src/catalog-routes.js")),
  ...(await load("src/supplier-catalog.js")),
  ...(await load("src/taxonomy.js")),
  ...(await load("src/reference-data.js")),
  ...(await load("src/product-template-data.js")),
  ...(await load("src/add-products.js")),
};
process.stdout.write(await v1Answers(modules));
