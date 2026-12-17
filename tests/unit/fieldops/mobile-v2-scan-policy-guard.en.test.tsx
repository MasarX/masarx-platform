/** @jest-environment jsdom */
import { english, scanPolicyGuard } from "./mobile-v2-scan-policy-guard";

describe.each([english])("scan policy guard in $language", scanPolicyGuard);
