import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./client/index.html", "./client/src/**/*.{js,jsx,ts,tsx}"],
  theme: {
    extend: {
      // The UI spec's type scale (extension/ui-tokens.css, docs/design-system.md).
      // Every named size lands on one of its eight steps; 4xl/5xl are the
      // signed-out hero's display sizes and nothing else.
      fontSize: {
        "2xs": ["11px", { lineHeight: "16px" }],   // eyebrow
        xs: ["12px", { lineHeight: "16px" }],      // label / meta
        support: ["13px", { lineHeight: "18px" }], // supporting text
        sm: ["14px", { lineHeight: "22px" }],      // body
        base: ["16px", { lineHeight: "24px" }],    // component heading
        lg: ["16px", { lineHeight: "24px" }],      // = base
        xl: ["20px", { lineHeight: "28px" }],      // section heading
        feature: ["22px", { lineHeight: "28px" }], // featured item
        "2xl": ["28px", { lineHeight: "36px" }],   // page title
        "3xl": ["28px", { lineHeight: "36px" }],   // = 2xl
        "4xl": ["36px", { lineHeight: "44px" }],   // display (hero only)
        "5xl": ["48px", { lineHeight: "56px" }],   // display (hero only)
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', '-apple-system', 'sans-serif'],
        serif: ['Literata', 'Georgia', 'serif'],
        // Cross-language reading font: one Noto-based sans stack that renders
        // every supported script (Latin, Cyrillic, JP, KR, SC, Devanagari) consistently.
        reader: ['Noto Sans', 'Noto Sans JP', 'Noto Sans KR', 'Noto Sans SC', 'Noto Sans Devanagari', 'Inter', 'system-ui', 'sans-serif'],
      },
      boxShadow: {
        "ui-elevated": "var(--ui-shadow-elevated)",
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      colors: {
        // Semantic UI-spec tokens. Prefer these in new code.
        ui: {
          bg: "var(--ui-bg-primary)",
          "bg-secondary": "var(--ui-bg-secondary)",
          surface: "var(--ui-surface)",
          "surface-elevated": "var(--ui-surface-elevated)",
          "surface-hover": "var(--ui-surface-hover)",
          border: "var(--ui-border)",
          "border-strong": "var(--ui-border-strong)",
          text: "var(--ui-text-primary)",
          "text-secondary": "var(--ui-text-secondary)",
          muted: "var(--ui-text-muted)",
          disabled: "var(--ui-text-disabled)",
          "button-primary": "var(--ui-button-primary)",
          "button-primary-text": "var(--ui-button-primary-text)",
          "button-secondary": "var(--ui-button-secondary)",
          "button-secondary-hover": "var(--ui-button-secondary-hover)",
          "button-soft": "var(--ui-button-soft)",
          "button-soft-hover": "var(--ui-button-soft-hover)",
          "border-soft": "var(--ui-border-soft)",
          ring: "var(--ui-focus-ring)",
        },
        green: {
          50: "#f2f4f1",
          400: "#7a9576",
          500: "#5e7a5a",
          600: "#4A5D46",
          700: "#3a4a37",
          800: "#2a3728",
          950: "#151c14",
        },
        border: "var(--border)",
        input: "var(--input)",
        ring: "var(--ring)",
        background: "var(--background)",
        foreground: "var(--foreground)",
        card: {
          DEFAULT: "var(--card)",
          foreground: "var(--card-foreground)",
        },
        popover: {
          DEFAULT: "var(--popover)",
          foreground: "var(--popover-foreground)",
        },
        primary: {
          DEFAULT: "var(--primary)",
          foreground: "var(--primary-foreground)",
        },
        secondary: {
          DEFAULT: "var(--secondary)",
          foreground: "var(--secondary-foreground)",
        },
        muted: {
          DEFAULT: "var(--muted)",
          foreground: "var(--muted-foreground)",
        },
        accent: {
          DEFAULT: "var(--accent)",
          foreground: "var(--accent-foreground)",
        },
        destructive: {
          DEFAULT: "var(--destructive)",
          foreground: "var(--destructive-foreground)",
        },
        chart: {
          "1": "var(--chart-1)",
          "2": "var(--chart-2)",
          "3": "var(--chart-3)",
          "4": "var(--chart-4)",
          "5": "var(--chart-5)",
        },
        sidebar: {
          DEFAULT: "var(--sidebar-background)",
          foreground: "var(--sidebar-foreground)",
          primary: "var(--sidebar-primary)",
          "primary-foreground": "var(--sidebar-primary-foreground)",
          accent: "var(--sidebar-accent)",
          "accent-foreground": "var(--sidebar-accent-foreground)",
          border: "var(--sidebar-border)",
          ring: "var(--sidebar-ring)",
        },
      },
      borderColor: {
        border: "var(--border)",
        input: "var(--input)",
        ring: "var(--ring)",
        primary: "var(--primary)",
        secondary: "var(--secondary)",
        destructive: "var(--destructive)",
      },
      backgroundColor: {
        background: "var(--background)",
        card: "var(--card)",
        popover: "var(--popover)",
        primary: "var(--primary)",
        secondary: "var(--secondary)",
        muted: "var(--muted)",
        accent: "var(--accent)",
        destructive: "var(--destructive)",
        sidebar: "var(--sidebar-background)",
      },
      textColor: {
        foreground: "var(--foreground)",
        "card-foreground": "var(--card-foreground)",
        "popover-foreground": "var(--popover-foreground)",
        "primary-foreground": "var(--primary-foreground)",
        "secondary-foreground": "var(--secondary-foreground)",
        "muted-foreground": "var(--muted-foreground)",
        "accent-foreground": "var(--accent-foreground)",
        "destructive-foreground": "var(--destructive-foreground)",
        "sidebar-foreground": "var(--sidebar-foreground)",
        "sidebar-primary-foreground": "var(--sidebar-primary-foreground)",
        "sidebar-accent-foreground": "var(--sidebar-accent-foreground)",
      },
      ringColor: {
        ring: "var(--ring)",
        "sidebar-ring": "var(--sidebar-ring)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
      },
    },
  },
  plugins: [
    require("tailwindcss-animate"),
    require("@tailwindcss/typography"),
  ],
};

export default config;
