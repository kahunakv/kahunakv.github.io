import {useEffect, useRef, useState} from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import {Highlight, Prism} from 'prism-react-renderer';
import {samples, topologies, languages, buildCode} from './samples';
import styles from './styles.module.css';

// A dark editor theme in the site's green palette. It stays the same in light and dark mode.
const editorTheme = {
  plain: {color: '#d8e6df', backgroundColor: 'transparent'},
  styles: [
    {types: ['comment', 'prolog', 'doctype', 'cdata'], style: {color: '#62806f', fontStyle: 'italic'}},
    {types: ['keyword', 'builtin', 'important', 'boolean'], style: {color: '#5eead4'}},
    {types: ['string', 'char', 'template-string', 'attr-value'], style: {color: '#fcd38d'}},
    {types: ['function', 'method', 'generic-method'], style: {color: '#93c5fd'}},
    {types: ['class-name', 'maybe-class-name', 'type-expression', 'constructor-invocation'], style: {color: '#c4b5fd'}},
    {types: ['number', 'constant'], style: {color: '#f9a8d4'}},
    {types: ['operator'], style: {color: '#9fb8ad'}},
    {types: ['punctuation'], style: {color: '#7f988d'}},
    {types: ['namespace'], style: {color: '#a7f3d0'}},
    {types: ['named-parameter'], style: {color: '#b9cfc5'}},
    {types: ['interpolation-punctuation'], style: {color: '#5eead4'}},
  ],
};

function Segmented({label, options, value, onChange}) {
  return (
    <div className={styles.segmented} role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={value === option.id}
          className={clsx(styles.segment, value === option.id && styles.segmentActive)}
          onClick={() => onChange(option.id)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

function CopyButton({text}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);

  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard access can be blocked; the code stays selectable.
    }
  };

  return (
    <button type="button" className={styles.copyButton} onClick={copy}>
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

function Editor({sample, topology, language}) {
  const {code, connectRange} = buildCode(sample, topology, language);
  const prismLanguage = languages.find((l) => l.id === language).prism;
  const [connectStart, connectEnd] = connectRange;

  return (
    <div className={styles.window}>
      <div className={styles.windowBar}>
        <span className={styles.dots} aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span className={styles.fileName}>{sample.file[language]}</span>
        <span className={styles.topologyBadge}>
          <span className={styles.badgeDot} aria-hidden="true" />
          {topologies[topology].badge}
        </span>
        <CopyButton text={code} />
      </div>
      <Highlight prism={Prism} theme={editorTheme} code={code} language={prismLanguage}>
        {({tokens, getLineProps, getTokenProps}) => (
          <pre
            key={`${sample.id}-${topology}-${language}`}
            className={styles.code}
            tabIndex={0}
            aria-label={`${sample.title} example in ${languages.find((l) => l.id === language).label}`}>
            <code>
              {tokens.map((line, i) => {
                const lineProps = getLineProps({line});
                const isConnect = i >= connectStart && i <= connectEnd;
                return (
                  <span
                    key={i}
                    {...lineProps}
                    className={clsx(lineProps.className, styles.line, isConnect && styles.lineConnect)}>
                    <span className={styles.lineNumber} aria-hidden="true">
                      {i + 1}
                    </span>
                    <span className={styles.lineContent}>
                      {line.map((token, key) => (
                        <span key={key} {...getTokenProps({token})} />
                      ))}
                      {'\n'}
                    </span>
                  </span>
                );
              })}
            </code>
          </pre>
        )}
      </Highlight>
      <div className={styles.windowFooter}>
        <span className={styles.footerMarker} aria-hidden="true" />
        Only the highlighted connection changes between a single node and a cluster.
      </div>
    </div>
  );
}

export default function CodeShowcase({Icon}) {
  const [sampleId, setSampleId] = useState(samples[0].id);
  const [topology, setTopology] = useState('single');
  const [language, setLanguage] = useState('dotnet');

  const sample = samples.find((s) => s.id === sampleId);
  const topo = topologies[topology];

  return (
    <div className={styles.showcase}>
      <div className={styles.toolbar}>
        <Segmented
          label="Deployment"
          value={topology}
          onChange={setTopology}
          options={Object.entries(topologies).map(([id, t]) => ({id, label: t.label}))}
        />
        <Segmented label="Client" value={language} onChange={setLanguage} options={languages} />
      </div>

      <div className={styles.layout}>
        <div className={styles.sampleList} role="group" aria-label="Examples">
          {samples.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={s.id === sampleId}
              className={clsx(styles.sampleButton, s.id === sampleId && styles.sampleActive)}
              onClick={() => setSampleId(s.id)}>
              <span className={styles.sampleIcon}>
                <Icon name={s.icon} />
              </span>
              <span className={styles.sampleText}>
                <span className={styles.sampleTitle}>{s.title}</span>
                <span className={styles.sampleHint}>{s.hint}</span>
              </span>
            </button>
          ))}
        </div>

        <div className={styles.main}>
          <Editor sample={sample} topology={topology} language={language} />

          <div className={styles.notes}>
            <div className={styles.note}>
              <p className={styles.noteEyebrow}>What this buys you</p>
              <ul className={styles.noteList}>
                {sample.points.map((point) => (
                  <li key={point}>{point}</li>
                ))}
              </ul>
              <Link className={styles.noteLink} to={sample.docs}>
                {sample.docsLabel} →
              </Link>
            </div>
            <div className={styles.note}>
              <p className={styles.noteEyebrow}>{topo.title}</p>
              <ul className={styles.noteList}>
                {topo.points.map((point) => (
                  <li key={point}>{point}</li>
                ))}
              </ul>
              {topo.command ? (
                <div className={styles.terminal}>
                  <span className={styles.prompt} aria-hidden="true">
                    $
                  </span>
                  <code>{topo.command}</code>
                </div>
              ) : null}
              <div className={styles.noteLinks}>
                {topo.links.map((link) => (
                  <Link key={link.to} className={styles.noteLink} to={link.to}>
                    {link.label} →
                  </Link>
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
