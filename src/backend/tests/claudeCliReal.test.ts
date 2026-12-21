import test from "node:test";
import { realClaude } from "./claudeBinary";

if (realClaude) require("./claudeCliRealSuite");
else test("real claude end-to-end checks", { skip: "the claude binary is not installed" }, () => undefined);
