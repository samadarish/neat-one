import { jsxDEV as reactJsxDEV } from 'react/jsx-dev-runtime';
import type { ElementType, Key } from 'react';
import { localizedType, localizedLinkProps } from './jsx-runtime.js';
import { LocalizedElement } from './react.js';
export { Fragment } from 'react/jsx-dev-runtime';
export type { JSX } from 'react/jsx-dev-runtime';

export function jsxDEV(type: ElementType, props: unknown, key: Key | undefined, isStaticChildren: boolean, source?: { fileName: string; lineNumber: number; columnNumber: number }, self?: unknown) {
  // React validates static children on the outer element, before the translation wrapper runs.
  if (localizedType(type, props)) {
    const { children } = props as { children?: unknown };
    return reactJsxDEV(LocalizedElement, { as: type, elementProps: props, children }, key, isStaticChildren, source, self);
  }
  const localized = localizedLinkProps(type, props);
  return reactJsxDEV(type, localized, key, isStaticChildren && localized === props, source, self);
}
