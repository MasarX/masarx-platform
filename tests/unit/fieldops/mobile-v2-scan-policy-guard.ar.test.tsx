/** @jest-environment jsdom */
import { arabic, scanPolicyGuard } from "./mobile-v2-scan-policy-guard";

describe.each([arabic])("scan policy guard in $language", scanPolicyGuard);
