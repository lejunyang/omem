import { describe } from "vitest";
import { dispatchClaimScenarios } from "./dispatch-claim.ts";

describe("single 认领，legacy 阶梯", () => dispatchClaimScenarios("legacy"));
