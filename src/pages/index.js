import clsx from 'clsx';
import Head from '@docusaurus/Head';
import Link from '@docusaurus/Link';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import InternalsExplorer from '../components/InternalsExplorer';
import CodeShowcase from '../components/CodeShowcase';
import styles from './index.module.css';

const proofPoints = [
  {icon: 'shield', label: 'Distributed locks'},
  {icon: 'database', label: 'Consistent key/value store'},
  {icon: 'hash', label: 'Ordered ID sequences'},
  {icon: 'check', label: 'Tested with Jepsen tools'},
];

const advantageCards = [
  {
    icon: 'shield',
    title: 'One worker per job',
    description:
      'Coordinate job ownership with leases and fencing tokens.',
  },
  {
    icon: 'database',
    title: 'Consistent shared state',
    description:
      'Use revision checks to update shared state safely.',
  },
  {
    icon: 'hash',
    title: 'Safe, ordered IDs',
    description:
      'Allocate IDs and ranges across nodes with retry-safe requests.',
  },
  {
    icon: 'shield',
    title: 'Built for 24/7 applications',
    description:
      'A three-replica partition can lose one replica and resume after a leader election.',
    link: '/docs/why-kahuna/#deterministic-simulation-testing',
    linkLabel: 'See how Kahuna tests recovery →',
  },
  {
    icon: 'layers',
    title: 'Grow your cluster online',
    description:
      'With replica placement enabled, rebalance across new nodes while serving traffic.',
    link: '/docs/replica-placement',
    linkLabel: 'Explore horizontal scaling →',
  },
  {
    icon: 'database',
    title: 'Less coordination glue to maintain',
    description:
      'Use one cluster for locks, shared state, and sequences.',
    link: '/blog/redis-postgres-and-kahuna',
    linkLabel: 'Why choose Kahuna? →',
  },
  {
    icon: 'code',
    title: 'Custom C# logic',
    description:
      'Run trusted C# validation in Kahuna Script transactions.',
    link: '/docs/scripts/user-defined-functions',
    linkLabel: 'Learn about user-defined functions →',
  },
  {
    icon: 'cpu',
    title: 'Fast enough for hot paths',
    description:
      'One laptop node reached 700k in-memory reads/s and 44k durable writes/s.',
    link: '/docs/benchmarking#current-numbers',
    linkLabel: 'See benchmark details →',
  },
  {
    icon: 'layers',
    title: 'Your choice of storage',
    description:
      'Use RocksDB, SQLite, in-memory storage, or the Solarium extension.',
    link: 'https://solariumdb.github.io/docs/integrations/kahuna/',
    linkLabel: 'Explore the Solarium integration →',
  },
];

const fitCards = [
  {
    title: 'Good fit',
    icon: 'check',
    items: [
      'Mission-critical services that run around the clock',
      'Growing workloads that need online cluster expansion',
      'Distributed locking for critical sections',
      'Reliable shared configuration and metadata',
      'Ordered ID allocation across nodes',
      'Custom C# functions inside transactions',
      'Multi-step workflows with compare-and-set',
      'Services that need quorum-backed coordination',
      'MIT-licensed Kahuna with no proprietary runtime fees',
    ],
  },
  {
    title: 'Not the target',
    icon: 'x',
    items: [
      'A general-purpose analytics database',
      'A document store for large unstructured datasets',
      'Fire-and-forget eventually consistent pipelines',
      'Single-node apps that do not need quorum or leader election',
    ],
  },
];

function Icon({name}) {
  const commonProps = {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.8',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  };

  const icons = {
    shield: <path d="M12 3l7 3v6c0 4.5-2.7 7.5-7 9-4.3-1.5-7-4.5-7-9V6l7-3Z" />,
    database: (
      <>
        <ellipse cx="12" cy="6" rx="7" ry="3" />
        <path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6" />
        <path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6" />
      </>
    ),
    hash: (
      <>
        <path d="M9 3L7 21" />
        <path d="M17 3l-2 18" />
        <path d="M4 9h16" />
        <path d="M3 15h16" />
      </>
    ),
    layers: (
      <>
        <path d="M12 3l9 5-9 5-9-5 9-5Z" />
        <path d="M3 12l9 5 9-5" />
        <path d="M3 16l9 5 9-5" />
      </>
    ),
    cpu: (
      <>
        <rect x="7" y="7" width="10" height="10" rx="2" />
        <path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3" />
      </>
    ),
    spark: <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z" />,
    code: (
      <>
        <path d="M8 9l-4 3 4 3" />
        <path d="M16 9l4 3-4 3" />
        <path d="M13 5l-2 14" />
      </>
    ),
    x: (
      <>
        <path d="M18 6L6 18" />
        <path d="M6 6l12 12" />
      </>
    ),
    check: <path d="M5 12l4 4L19 6" />,
  };

  return <svg {...commonProps}>{icons[name]}</svg>;
}

function SectionHeading({eyebrow, title, subtitle}) {
  return (
    <div className={styles.sectionHeading}>
      <p className={styles.sectionEyebrow}>{eyebrow}</p>
      <Heading as="h2" className={styles.sectionTitle}>
        {title}
      </Heading>
      {subtitle ? <p className={styles.sectionSubtitle}>{subtitle}</p> : null}
    </div>
  );
}

function HomepageHeader() {
  return (
    <header className={clsx('hero', styles.heroBanner)}>
      <div className={clsx('container', styles.heroInner)}>
        <div className={styles.heroContent}>
          {/* The page heading is this line, so that it has the product name and what it is. */}
          <Heading as="h1" className={styles.heroEyebrow}>
            Kahuna: open-source distributed locks and key/value store for .NET
          </Heading>
          <p className={styles.heroTitle}>Coordinate work across your services</p>
          <p className={styles.heroSubtitle}>
            An easy-to-use distributed systems toolkit. Give one worker ownership of a job,
            keep shared data consistent, and allocate IDs safely across services with
            <strong> distributed locks</strong>, a <strong>consistent key/value store</strong>,
            and <strong>ordered ID sequences</strong>.
          </p>
          <p className={styles.heroSupport}>
            Built for mission-critical applications, with automatic failover and online scaling.
            One coordination layer for .NET and TypeScript, with less glue code to maintain across Redis and an RDBMS.
          </p>
          <div className={styles.buttons}>
            <Link className="button button--primary button--lg" to="/docs/getting-started">
              Get started
            </Link>
            <Link className="button button--secondary button--lg" to="/playground">
              Try it in your browser
            </Link>
          </div>
          <div className={styles.proofGrid}>
            {proofPoints.map((point) => (
              <div key={point.label} className={styles.proofPill}>
                <span className={styles.proofIcon}>
                  <Icon name={point.icon} />
                </span>
                <span>{point.label}</span>
              </div>
            ))}
          </div>
        </div>
        <div className={styles.heroMedia} aria-hidden="true">
          <div className={styles.heroScene}>
            <img src="/img/hero-laptop.png" alt="" className={styles.heroLaptop} />
            <span className={styles.heroCursor} />
            <div className={styles.heroChameleon}>
              <img src="/img/hero-chameleon.png" alt="" className={styles.heroBody} />
              <img src="/img/hero-chameleon-pupil.png" alt="" className={styles.heroPupil} />
              <span className={styles.heroEyelid}><span /></span>
            </div>
          </div>
        </div>
      </div>
    </header>
  );
}

export default function Home() {
  const {siteConfig} = useDocusaurusContext();
  // Search engines read the name of the site from this data. Without it, Google
  // can show "GitHub" as the name of a github.io site.
  const siteData = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: siteConfig.title,
    alternateName: ['Kahuna KV', 'kahunakv.github.io'],
    url: `${siteConfig.url}/`,
  };
  return (
    <Layout
      title="Distributed locks and key/value store for .NET"
      description="Coordinate workers, share consistent state, and allocate ordered IDs with Kahuna. Distributed locks, a key/value store, and sequences with automatic failover and online scaling.">
      <Head>
        <script type="application/ld+json">{JSON.stringify(siteData)}</script>
      </Head>
      <HomepageHeader />
      <main>
        <section className={styles.primarySection}>
          <div className="container">
            <SectionHeading
              eyebrow="Why Kahuna"
              title="Give your services a shared source of truth"
              subtitle="When multiple workers act on the same data, they need to agree on ownership, updates, and retries. Kahuna provides those building blocks—and keeps them replicated as your application grows."
            />
            <div className={styles.cardGrid}>
              {advantageCards.map((card) => (
                <div key={card.title} className={styles.advantageCard}>
                  <div className={styles.cardHeader}>
                    <span className={styles.cardIcon}>
                      <Icon name={card.icon} />
                    </span>
                    <Heading as="h3" className={styles.cardTitle}>
                      {card.title}
                    </Heading>
                  </div>
                  <p className={styles.cardDescription}>{card.description}</p>
                  {card.link ? <Link to={card.link}>{card.linkLabel}</Link> : null}
                </div>
              ))}
            </div>
          </div>
        </section>

        <InternalsExplorer />

        <section className={styles.bandSection}>
          <div className="container">
            <SectionHeading
              eyebrow="Where it fits"
              title="Use it for shared ownership and control-plane work"
              subtitle="Fewer duplicate workers, fewer stale writes, fewer homegrown coordination paths"
            />
            <div className={styles.fitGrid}>
              {fitCards.map((card) => (
                <div key={card.title} className={styles.fitCard}>
                  <div className={styles.cardHeader}>
                    <span className={styles.cardIcon}>
                      <Icon name={card.icon} />
                    </span>
                    <Heading as="h3" className={styles.cardTitle}>
                      {card.title}
                    </Heading>
                  </div>
                  <ul className={styles.fitList}>
                    {card.items.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className={styles.primarySection}>
          <div className="container">
            <SectionHeading
              eyebrow="Example"
              title="The same code on one node or a full cluster"
              subtitle="Start with one node on your laptop. To move to a replicated cluster, add endpoints. Pick a building block to see the client code."
            />
            <CodeShowcase Icon={Icon} />
            <div className={styles.footerActions}>
              <Link className="button button--primary button--lg" to="/docs/distributed-locks">
                Explore locks
              </Link>
              <Link className="button button--secondary button--lg" to="/docs/dotnet-client">
                Explore the .NET client
              </Link>
              <Link className="button button--secondary button--lg" to="/docs/typescript-client">
                Explore the TypeScript client
              </Link>
              <Link className="button button--secondary button--lg" to="/docs/scripts/user-defined-functions">
                Explore user-defined functions
              </Link>
            </div>
          </div>
        </section>
      </main>
    </Layout>
  );
}
