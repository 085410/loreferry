import { uiCopy } from "./community/advanced-copy.ts";
import type { AppearancePreferences } from "../../src/shared/types.ts";

export const DEFAULT_ACCENT = "#19776a";
export const ACCENTS = [
  { get name() { return uiCopy("松石绿"); }, color: DEFAULT_ACCENT }, { get name() { return uiCopy("晴空蓝"); }, color: "#2563eb" },
  { get name() { return uiCopy("鸢尾紫"); }, color: "#7c3aed" }, { get name() { return uiCopy("玫瑰红"); }, color: "#be185d" },
  { get name() { return uiCopy("琥珀橙"); }, color: "#b45309" }, { get name() { return uiCopy("湖水青"); }, color: "#087f8c" },
  { get name() { return uiCopy("石墨灰"); }, color: "#475569" },
];
export const validAccent = (value: string) => /^#[0-9a-f]{6}$/i.test(value);
export function localAppearance(): AppearancePreferences {
  try {
    const mode = localStorage.getItem("loreferry:theme");
    const accentColor = localStorage.getItem("loreferry:accent") ?? DEFAULT_ACCENT;
    return { mode: mode === "dark" || mode === "system" ? mode : "light", accentColor: validAccent(accentColor) ? accentColor : DEFAULT_ACCENT };
  } catch { return { mode: "light", accentColor: DEFAULT_ACCENT }; }
}
type RGB = [number, number, number];
const rgb = (hex: string): RGB => [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16)) as RGB;
const hex = (value: RGB) => "#" + value.map(channel => Math.round(channel).toString(16).padStart(2, "0")).join("");
const mix = (front: RGB, back: RGB, amount: number): RGB => front.map((channel, index) => channel * amount + back[index] * (1 - amount)) as RGB;
const luminance = (color: RGB) => color.map(channel => { const value = channel / 255; return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4; })
  .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
const contrast = (a: RGB, b: RGB) => (Math.max(luminance(a), luminance(b)) + .05) / (Math.min(luminance(a), luminance(b)) + .05);
export function accentTokens(value: string, dark: boolean): Record<string, string> {
  const source = rgb(validAccent(value) ? value : DEFAULT_ACCENT);
  const surface = rgb(dark ? "#1b2427" : "#ffffff");
  let accent = source;
  for (let step = 0; step < 40; step++) {
    const soft = mix(accent, surface, dark ? .20 : .14);
    if (contrast(accent, surface) >= 4.6 && contrast(accent, soft) >= 4.6) break;
    accent = mix(accent, dark ? [255, 255, 255] : [0, 0, 0], .92);
  }
  // Preserve the established default palette while deriving all other hues at the same strengths.
  const defaults = value.toLowerCase() === DEFAULT_ACCENT;
  const main = defaults ? (dark ? "#46b6a4" : DEFAULT_ACCENT) : hex(accent);
  const ink = rgb(main);
  return {
    "--lf-accent": main,
    "--lf-accent-strong": defaults ? (dark ? "#6acdbb" : "#126457") : hex(mix(ink, dark ? [255, 255, 255] : [0, 0, 0], .82)),
    "--lf-accent-soft": defaults ? (dark ? "#213d37" : "#dcefe6") : hex(mix(ink, surface, dark ? .20 : .14)),
    "--lf-accent-faint": defaults ? (dark ? "#1c2d29" : "#eff8f3") : hex(mix(ink, surface, dark ? .09 : .055)),
    "--surface-hover": hex(mix(ink, surface, dark ? .14 : .09)),
    "--accent-contrast": contrast(ink, [255, 255, 255]) >= 4.5 ? "#ffffff" : "#142029",
    "--border": defaults ? (dark ? "#2c3b3a" : "#d5e3dc") : hex(mix(ink, rgb(dark ? "#343b43" : "#dde1e6"), .13)),
    "--border-strong": defaults ? (dark ? "#3c4c49" : "#c3d6ce") : hex(mix(ink, rgb(dark ? "#48515a" : "#cbd1d9"), .18)),
  };
}
export function applyAppearance(preferences: AppearancePreferences, dark: boolean) {
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  const tokens = accentTokens(preferences.accentColor, dark);
  for (const [name, value] of Object.entries(tokens)) document.documentElement.style.setProperty(name, value);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", tokens["--lf-accent"]);
  try { localStorage.setItem("loreferry:theme", preferences.mode); localStorage.setItem("loreferry:accent", preferences.accentColor); } catch { /* Server preferences remain available when browser storage is disabled. */ }
}
