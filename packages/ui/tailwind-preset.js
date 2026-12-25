module.exports = {
  theme: {
    extend: {
      colors: {
        "ui-paper": "rgb(var(--ui-paper) / <alpha-value>)",
        "ui-surface": "rgb(var(--ui-surface) / <alpha-value>)",
        "ui-highlight": "rgb(var(--ui-highlight) / <alpha-value>)",
        "ui-ink": "rgb(var(--ui-ink) / <alpha-value>)",
        "ui-muted": "rgb(var(--ui-muted) / <alpha-value>)",
        "ui-border": "rgb(var(--ui-border) / <alpha-value>)",
        "ui-accent": "rgb(var(--ui-accent) / <alpha-value>)",
        "ui-accent-ink": "rgb(var(--ui-accent-ink) / <alpha-value>)",
        "ui-accent-hover": "rgb(var(--ui-accent-hover) / <alpha-value>)",
        "ui-accent-soft": "rgb(var(--ui-accent-soft) / <alpha-value>)",
        "ui-subtle": "rgb(var(--ui-subtle) / <alpha-value>)",
        "ui-border-strong": "rgb(var(--ui-border-strong) / <alpha-value>)",
        "ui-border-field": "rgb(var(--ui-border-field) / <alpha-value>)",
        "ui-accent-soft-ink": "rgb(var(--ui-accent-soft-ink) / <alpha-value>)",
        "ui-action": "rgb(var(--ui-action) / <alpha-value>)",
        "ui-action-hover": "rgb(var(--ui-action-hover) / <alpha-value>)",
        "ui-action-ink": "rgb(var(--ui-action-ink) / <alpha-value>)",
        "ui-route": "rgb(var(--ui-route) / <alpha-value>)",
        "ui-route-casing": "rgb(var(--ui-route-casing) / <alpha-value>)",
        "ui-land": "rgb(var(--ui-land) / <alpha-value>)",
        "ui-chrome": "rgb(var(--ui-chrome) / <alpha-value>)",
        "ui-chrome-ink": "rgb(var(--ui-chrome-ink) / <alpha-value>)",
        "ui-chrome-muted": "rgb(var(--ui-chrome-muted) / <alpha-value>)",
        "ui-chrome-line": "rgb(var(--ui-chrome-line) / <alpha-value>)",
        "ui-chrome-field": "rgb(var(--ui-chrome-field) / <alpha-value>)",
        "ui-chrome-success": "rgb(var(--ui-chrome-success) / <alpha-value>)",
        "ui-chrome-warning": "rgb(var(--ui-chrome-warning) / <alpha-value>)",
        "ui-chrome-danger": "rgb(var(--ui-chrome-danger) / <alpha-value>)",
        "ui-success": "rgb(var(--ui-success) / <alpha-value>)",
        "ui-success-soft": "rgb(var(--ui-success-soft) / <alpha-value>)",
        "ui-success-soft-ink": "rgb(var(--ui-success-soft-ink) / <alpha-value>)",
        "ui-warning": "rgb(var(--ui-warning) / <alpha-value>)",
        "ui-warning-soft": "rgb(var(--ui-warning-soft) / <alpha-value>)",
        "ui-warning-soft-ink": "rgb(var(--ui-warning-soft-ink) / <alpha-value>)",
        "ui-danger": "rgb(var(--ui-danger) / <alpha-value>)",
        "ui-danger-ink": "rgb(var(--ui-danger-ink) / <alpha-value>)",
        "ui-danger-soft": "rgb(var(--ui-danger-soft) / <alpha-value>)",
        "ui-danger-soft-ink": "rgb(var(--ui-danger-soft-ink) / <alpha-value>)",
        "ui-info": "rgb(var(--ui-info) / <alpha-value>)",
        "ui-info-soft": "rgb(var(--ui-info-soft) / <alpha-value>)",
        "ui-info-soft-ink": "rgb(var(--ui-info-soft-ink) / <alpha-value>)"
      },
      fontFamily: {
        sans: "var(--font-sans)",
        display: "var(--font-display)",
        mono: "var(--font-mono)"
      },
      boxShadow: {
        soft: "var(--ui-shadow-soft)"
      },
      transitionDuration: {
        DEFAULT: "var(--ui-dur-base)"
      },
      keyframes: {
        "fade-in": {
          "0%": { opacity: "0" },
          "100%": { opacity: "1" }
        },
        "fade-up": {
          "0%": { opacity: "0", transform: "translateY(8px)" },
          "100%": { opacity: "1", transform: "translateY(0)" }
        },
        "slide-up": {
          "0%": { opacity: "0", transform: "translateY(14px)" },
          "100%": { opacity: "1", transform: "translateY(0)" }
        },
        "slide-down": {
          "0%": { opacity: "1", transform: "translateY(0)" },
          "100%": { opacity: "0", transform: "translateY(14px)" }
        },
        "scale-in": {
          "0%": { opacity: "0", transform: "scale(0.98)" },
          "100%": { opacity: "1", transform: "scale(1)" }
        },
        "pulse-dot": {
          "0%, 100%": { opacity: "1" },
          "50%": { opacity: "0.4" }
        },
        "shimmer": {
          "0%": { "background-position": "200% 0" },
          "100%": { "background-position": "-200% 0" }
        },
        "slide-in-right": {
          "0%": { opacity: "0", transform: "translateX(16px)" },
          "100%": { opacity: "1", transform: "translateX(0)" }
        },
        "slide-out-right": {
          "0%": { opacity: "1", transform: "translateX(0)" },
          "100%": { opacity: "0", transform: "translateX(16px)" }
        }
      },
      animation: {
        "fade-in": "fade-in var(--ui-dur-base) ease-out",
        "drawer-fade-in": "fade-in var(--ui-dur-drawer) ease-out",
        "fade-up": "fade-up var(--ui-dur-base) ease-out",
        "slide-up": "slide-up var(--ui-dur-drawer) ease-out",
        "slide-down": "slide-down var(--ui-dur-drawer) ease-in forwards",
        "scale-in": "scale-in var(--ui-dur-base) ease-out",
        "pulse-dot": "pulse-dot 1.5s ease-in-out infinite",
        "shimmer": "shimmer 2s ease-in-out infinite",
        "slide-in-right": "slide-in-right var(--ui-dur-drawer) ease-out",
        "slide-out-right": "slide-out-right var(--ui-dur-drawer) ease-in forwards"
      }
    }
  }
};
