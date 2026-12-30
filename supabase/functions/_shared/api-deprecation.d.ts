export declare function parseApiUtcInstant(value: string, label?: string): Date;
export declare function validateApiDeprecationLink(value: string, label?: string): string;
export declare function applyApiDeprecationHeaders(headers: HeadersInit, config: { deprecated?: boolean; sunset?: string; link?: string } | null | undefined, now?: Date): Headers;
export declare function readApiDeprecationConfig(functionName: string): { deprecated: true; sunset: string; link: string } | null;
