"use client";

import * as React from "react";

// The gate wraps every page, but only a signed-out one shows the form, so signed-in pages do not load its code.
// Not next/dynamic: from this shared package it makes each page preload a chunk that the build does not write.
const SignIn = React.lazy(() => import("./auth-sign-in").then((mod) => ({ default: mod.AuthSignIn })));
const MfaSignIn = React.lazy(() => import("./auth-sign-in").then((mod) => ({ default: mod.AuthMfaSignIn })));

export function AuthSignIn(props: React.ComponentProps<typeof SignIn>) {
  return (
    <React.Suspense fallback={null}>
      <SignIn {...props} />
    </React.Suspense>
  );
}

export function AuthMfaSignIn() {
  return (
    <React.Suspense fallback={null}>
      <MfaSignIn />
    </React.Suspense>
  );
}
