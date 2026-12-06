---
"harnery": minor
---

Add accessibility and enlarged-text checks to `harn browse`. `--check-a11y [selector]` runs the WCAG 2.x A/AA rules with the bundled engine (labels, alternative text, page language, ARIA, contrast, target size, zoom locks), reports each violated rule with its impact and elements, and fails at a chosen `--check-a11y-impact`; `--check-a11y-best-practice` adds heading-order and landmark rules. `--text-scale <factor>` enlarges text after load, through the browser default font size (`--text-scale-source browser`) or the operating-system text scale (`os`, honored only by pages with `<meta name="text-scale" content="scale">`), so every later check and the screenshot see the enlarged page. `--check-text-scale [selector]` reports the text that did not grow, the root font size before and after, and the meta tag. Both checks annotate screenshots and have `-fail` flags. A bare `--check-hit` now checks the whole document instead of running nothing.
