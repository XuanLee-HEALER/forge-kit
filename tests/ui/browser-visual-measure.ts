import { expect } from "bun:test";
import type { Locator, Page } from "playwright-core";

export type RGB = [number, number, number];
export type Theme = "light" | "dark";
export type Evidence = Record<string, unknown>;
export const tolerance = 0.5;

/** Allow web fonts and scroll-induced layout to settle before sampling the rendered surface. */
export async function settled(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });
}

export async function boxes(locator: Locator) {
  return locator.evaluateAll((nodes) =>
    nodes.map((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    }),
  );
}

export async function pageWidth(page: Page, evidence: Evidence, label: string) {
  const width = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  evidence[label] = width;
  expect(width.scroll, label).toBe(width.client);
}

/** Read layout values and alpha-composite each element background from the canvas outward. */
export async function appearances(locator: Locator) {
  return locator.evaluateAll((elements) => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const paint = (value: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
      return { rgb: [r, g, b] as [number, number, number], alpha: a / 255 };
    };
    const over = (background: [number, number, number], value: string) => {
      const { rgb, alpha } = paint(value);
      return background.map((channel, i) => rgb[i] * alpha + channel * (1 - alpha)) as typeof background;
    };
    return elements.map((element) => {
      const s = getComputedStyle(element);
      const ancestorPaints = [];
      for (let node = element.parentElement; node; node = node.parentElement) {
        ancestorPaints.unshift(getComputedStyle(node).backgroundColor);
      }
      const parent = ancestorPaints.reduce(over, [255, 255, 255]);
      const background = over(parent, s.backgroundColor);
      const rect = element.getBoundingClientRect();
      const extendsOutline = Math.max(0, parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset));
      let outlineClipped =
        rect.left - extendsOutline < -0.5 ||
        rect.right + extendsOutline > document.documentElement.clientWidth + 0.5 ||
        rect.top - extendsOutline < -0.5 ||
        rect.bottom + extendsOutline > window.innerHeight + 0.5;
      for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
        const ancestor = getComputedStyle(node);
        const bounds = node.getBoundingClientRect();
        const left = bounds.left + node.clientLeft;
        const top = bounds.top + node.clientTop;
        if (
          (/^(?:hidden|auto|scroll|clip)$/.test(ancestor.overflowX) &&
            (rect.left - extendsOutline < left - 0.5 ||
              rect.right + extendsOutline > left + node.clientWidth + 0.5)) ||
          (/^(?:hidden|auto|scroll|clip)$/.test(ancestor.overflowY) &&
            (rect.top - extendsOutline < top - 0.5 ||
              rect.bottom + extendsOutline > top + node.clientHeight + 0.5))
        ) {
          outlineClipped = true;
        }
      }
      return {
        color: s.color,
        fill: s.backgroundColor,
        foreground: over(background, s.color),
        background,
        parent,
        font: parseFloat(s.fontSize),
        leading: parseFloat(s.lineHeight),
        weight: parseFloat(s.fontWeight),
        numeric: s.fontVariantNumeric,
        align: s.textAlign,
        radius: parseFloat(s.borderTopLeftRadius),
        bottom: parseFloat(s.borderBottomWidth),
        left: parseFloat(s.borderLeftWidth),
        bottomColor: paint(s.borderBottomColor).rgb,
        leftColor: paint(s.borderLeftColor).rgb,
        shadow: s.boxShadow,
        outline: {
          color: over(parent, s.outlineColor),
          width: parseFloat(s.outlineWidth),
          style: s.outlineStyle,
          visible: element.matches(":focus-visible") && element === document.activeElement,
          clipped: outlineClipped,
        },
      };
    });
  });
}

export function ratio(a: RGB, b: RGB) {
  const luminance = (rgb: RGB) =>
    rgb.reduce((sum, value, i) => {
      const channel = value / 255;
      const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      return sum + linear * [0.2126, 0.7152, 0.0722][i];
    }, 0);
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light + 0.05) / (dark + 0.05);
}

/** Check WCAG AA against the actual nested backgrounds of each visible sample. */
export async function textContrast(locator: Locator, evidence: Evidence, label: string) {
  const samples = await appearances(locator.filter({ visible: true }));
  expect(samples.length, label).toBeGreaterThan(0);
  const measured = samples.map((sample) => ({
    ...sample,
    contrast: ratio(sample.foreground, sample.background),
    minimum: sample.font >= 24 || (sample.font >= 18.67 && sample.weight >= 700) ? 3 : 4.5,
  }));
  evidence[label] = measured;
  for (const sample of measured) {
    expect(sample.contrast, label).toBeGreaterThanOrEqual(sample.minimum);
  }
  return measured;
}

export async function keyboardOutline(locator: Locator, evidence: Evidence, label: string) {
  const [{ outline, parent }] = await appearances(locator);
  const contrast = ratio(outline.color, parent);
  evidence[label] = { outline, parent, contrast };
  expect(outline.visible, label).toBe(true);
  expect(outline.clipped, label).toBe(false);
  expect(outline.width, label).toBeGreaterThanOrEqual(1);
  expect(outline.style, label).not.toBe("none");
  expect(contrast, label).toBeGreaterThanOrEqual(3);
  return outline.color;
}

/** Verify that a known end marker reaches the visible scrollport at maximum local scroll. */
export async function scrollToEnd(container: Locator, evidence: Evidence, label: string, endText?: string) {
  const dimensions = await container.evaluate((node, marker) => {
    node.scrollLeft = node.scrollWidth;
    const left = node.getBoundingClientRect().left + node.clientLeft;
    let visibleMarker: boolean | undefined;
    if (marker) {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      visibleMarker = false;
      for (let leaf = walker.nextNode(); leaf; leaf = walker.nextNode()) {
        const start = leaf.textContent?.lastIndexOf(marker) ?? -1;
        if (start < 0) continue;
        range.setStart(leaf, start);
        range.setEnd(leaf, start + marker.length);
        const bounds = range.getBoundingClientRect();
        visibleMarker ||= bounds.left >= left - 1 && bounds.right <= left + node.clientWidth + 1;
      }
    }
    return {
      visibleMarker,
      client: node.clientWidth,
      scroll: node.scrollWidth,
      offset: node.scrollLeft,
      endpoint: left + node.scrollWidth - node.scrollLeft,
      viewportRight: left + node.clientWidth,
    };
  }, endText);
  evidence[label] = dimensions;
  if (endText) expect(dimensions.visibleMarker, label).toBe(true);
  expect(dimensions.scroll, label).toBeGreaterThan(dimensions.client);
  expect(dimensions.offset, label).toBeGreaterThan(0);
  expect(Math.abs(dimensions.endpoint - dimensions.viewportRight), label).toBeLessThanOrEqual(1);
  await container.evaluate((node) => {
    node.scrollLeft = 0;
  });
  return dimensions;
}
