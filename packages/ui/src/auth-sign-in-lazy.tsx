"use client";

import dynamic from "next/dynamic";

// The gate wraps every page, but only a signed-out one shows the form, so signed-in pages do not load its code.
export const AuthSignIn = dynamic(() => import("./auth-sign-in").then((mod) => mod.AuthSignIn));
export const AuthMfaSignIn = dynamic(() => import("./auth-sign-in").then((mod) => mod.AuthMfaSignIn));
