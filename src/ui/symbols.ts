/** Glyphs with ASCII stand-ins, chosen once from the terminal's capabilities. */
export interface Symbols {
  ok: string; fail: string; skip: string; warn: string; pending: string;
  bullet: string; arrow: string; dot: string; mark: string; ellipsis: string;
  barFull: string; barEmpty: string; rule: string;
  boxH: string; boxV: string; boxTL: string; boxTR: string; boxBL: string; boxBR: string;
  spinner: string[];
}

export const UNICODE: Symbols = {
  ok: "✓", fail: "✗", skip: "–", warn: "!", pending: "○",
  bullet: "•", arrow: "→", dot: "·", mark: "◆", ellipsis: "…",
  barFull: "█", barEmpty: "░", rule: "─",
  boxH: "─", boxV: "│", boxTL: "╭", boxTR: "╮", boxBL: "╰", boxBR: "╯",
  spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
};

export const ASCII: Symbols = {
  ok: "+", fail: "x", skip: "-", warn: "!", pending: "o",
  bullet: "*", arrow: "->", dot: ".", mark: "#", ellipsis: "...",
  barFull: "#", barEmpty: "-", rule: "-",
  boxH: "-", boxV: "|", boxTL: "+", boxTR: "+", boxBL: "+", boxBR: "+",
  spinner: ["-", "\\", "|", "/"],
};

export const symbolsFor = (unicode: boolean): Symbols => (unicode ? UNICODE : ASCII);
