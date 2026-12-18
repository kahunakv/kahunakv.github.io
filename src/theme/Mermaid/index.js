// Ejected from @docusaurus/theme-mermaid so each color mode gets its own
// themeVariables. The stock component shares one options object across modes.
import React, {useEffect, useMemo, useRef, useState} from 'react';
import ErrorBoundary from '@docusaurus/ErrorBoundary';
import {
  ErrorBoundaryErrorMessageFallback,
  useColorMode,
} from '@docusaurus/theme-common';
import {
  MermaidContainerClassName,
  useMermaidConfig,
} from '@docusaurus/theme-mermaid/client';
import styles from './styles.module.css';

// Mermaid is a mutable singleton: initialize() and render() must not
// interleave. A page that loads in dark mode renders each diagram twice
// (light, then dark); overlapping renders that share an element id leave a
// diagram empty. Run renders one at a time, give each its own id, and drop
// results that a newer render has replaced.
let renderQueue = Promise.resolve();
let renderCount = 0;

function renderSerially(task) {
  const next = renderQueue.then(task, task);
  renderQueue = next.catch(() => {});
  return next;
}

async function renderMermaid(text, config) {
  const mermaid = (await import('mermaid')).default;
  const id = `mermaid-svg-${++renderCount}`;
  mermaid.initialize(config);
  try {
    return await mermaid.render(id, text);
  } catch (e) {
    // Mermaid leaves an error element in the DOM when parsing fails.
    document.querySelector(`#d${id}`)?.remove();
    throw e;
  }
}

function useMermaidRenderResult({text, config}) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    let current = true;
    renderSerially(() => renderMermaid(text, config))
      .then((rendered) => {
        if (current) setResult(rendered);
      })
      .catch((e) => {
        if (current) {
          // Rethrow during render so the error boundary shows the failure.
          setResult(() => {
            throw e;
          });
        }
      });
    return () => {
      current = false;
    };
  }, [text, config]);
  return result;
}

const fontFamily = "'Inter Variable', system-ui, sans-serif";

// Match the site accents. Use quieter lines for lifelines and group boundaries.
const palettes = {
  light: {
    background: '#ffffff',
    text: '#203234',
    node: '#e5f7ef',
    border: '#359779',
    line: '#007a55',
    surface: '#f5f8f8',
    divider: '#b7cbc8',
    leader: {fill: '#007a55', stroke: '#006448', text: '#ffffff'},
  },
  dark: {
    background: '#111719',
    text: '#e2eeeb',
    node: '#14382f',
    border: '#39ad88',
    line: '#5ee0b0',
    surface: '#1b2629',
    divider: '#41585a',
    leader: {fill: '#5ee0b0', stroke: '#96f0cd', text: '#102820'},
  },
};

function themeVariables(colorMode) {
  const {background, text, node, border, line, surface, divider} = palettes[colorMode];
  return {
    darkMode: colorMode === 'dark',
    fontFamily,
    background,
    primaryColor: node,
    primaryTextColor: text,
    primaryBorderColor: border,
    secondaryColor: surface,
    tertiaryColor: surface,
    mainBkg: node,
    nodeBorder: border,
    textColor: text,
    titleColor: text,
    lineColor: line,
    clusterBkg: surface,
    clusterBorder: divider,
    edgeLabelBackground: background,
    noteBkgColor: surface,
    noteBorderColor: divider,
    noteTextColor: text,
    actorBkg: node,
    actorBorder: border,
    actorTextColor: text,
    actorLineColor: divider,
    signalColor: line,
    signalTextColor: text,
    labelBoxBkgColor: surface,
    labelBoxBorderColor: divider,
    labelTextColor: text,
    loopTextColor: text,
  };
}

// Rounded corners for plain nodes and subgraphs.
function themeCSS(colorMode) {
  const {leader} = palettes[colorMode];
  return `
  .node rect, .node .label-container { rx: 8px; ry: 8px; }
  .cluster rect { rx: 12px; ry: 12px; }
  .cluster-label .nodeLabel { font-weight: 700; }
  .node.leader rect, .node.leader polygon, .node.leader path { fill: ${leader.fill}; stroke: ${leader.stroke}; }
  .node.leader .nodeLabel, .node.leader .nodeLabel p { color: ${leader.text}; }
  .node.leader text { fill: ${leader.text}; }
`;
}

function useKahunaMermaidConfig() {
  const {colorMode} = useColorMode();
  const config = useMermaidConfig();
  return useMemo(
    () => ({
      ...config,
      themeVariables: {...themeVariables(colorMode), ...config.themeVariables},
      themeCSS: `${themeCSS(colorMode)}${config.themeCSS ?? ''}`,
    }),
    [colorMode, config],
  );
}

function MermaidRenderResult({renderResult}) {
  const ref = useRef(null);
  useEffect(() => {
    const div = ref.current;
    renderResult.bindFunctions?.(div);
    // Keep labels legible on narrow screens: a wide diagram never shrinks
    // below 70% of its natural size; its container scrolls instead.
    const svg = div.querySelector('svg');
    const width = svg?.viewBox?.baseVal?.width;
    if (width) {
      svg.style.minWidth = `${Math.round(width * 0.7)}px`;
    }
  }, [renderResult]);
  return (
    <div
      ref={ref}
      className={`${MermaidContainerClassName} ${styles.container}`}
      // eslint-disable-next-line react/no-danger
      dangerouslySetInnerHTML={{__html: renderResult.svg}}
    />
  );
}

function MermaidRenderer({value}) {
  const config = useKahunaMermaidConfig();
  const renderResult = useMermaidRenderResult({text: value, config});
  if (renderResult === null) {
    return null;
  }
  return <MermaidRenderResult renderResult={renderResult} />;
}

export default function Mermaid(props) {
  return (
    <ErrorBoundary
      fallback={(params) => <ErrorBoundaryErrorMessageFallback {...params} />}>
      <MermaidRenderer {...props} />
    </ErrorBoundary>
  );
}
