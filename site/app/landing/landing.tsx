// chatrig's landing page, built from Alloy: MarketingNav, Band and ClosingBand for the page, and a foot of its own; the product
// shown working in the hero; one piece to press (the permission modes). One accent button a view: the main action
// ("Install chatrig") wears the accent in the hero and the close, and the nav's copy of it is ink.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router";
import {
  AlloyProvider,
  Band,
  Button,
  Card,
  ClosingBand,
  Disclosure,
  DisclosureGroup,
  MarketingNav,
  TextLink,
} from "@c0nn3ct-info/alloy";
import { ArrowUpRight, BookOpen, Check, Download, FileText, GitPullRequest, Github, History, House, Languages, Mail, Plus, ShieldCheck } from "lucide-react";
import { Lockup } from "#app/components/logo.tsx";
import { HeroScene } from "#app/landing/hero-scene.tsx";
import { localized, type Lang } from "#app/lib/i18n.ts";
import { MAIL, REPO } from "#app/lib/site.ts";
import { WORDS, type Words } from "#app/landing/copy.ts";
import { Demo } from "#app/landing/demo.tsx";
import { Install } from "#app/landing/install.tsx";
import { CLIENTS } from "#app/landing/connect.ts";
import { plain, rich } from "#app/landing/rich.tsx";
import { BrandMark, type BrandKey } from "#app/landing/marks.tsx";
import { Permissions } from "#app/landing/permissions.tsx";
import { AgentChapters } from "#app/landing/scenes.tsx";

const RU_WORDS = {
  CodeBlock: {
    copy: (l: string) => `Скопировать: ${l}`,
    copied: (l: string) => `Скопировано: ${l}`,
    failed: (l: string) => `Не удалось скопировать: ${l}`,
    code: (l: string) => `Код: ${l}`,
  },
  Tabs: { previous: "Назад", next: "Дальше" },
  MessageBubble: { you: "Вы" },
};


/** The headline, each word rising on its own. */
function Rise({ text }: { text: string }) {
  const words = text.split(" ").filter(Boolean);
  return (
    <>
      {words.map((word, i) => (
        <span key={i}>
          <span className="rise" style={{ "--i": i } as CSSProperties}>
            {word}
          </span>
          {i < words.length - 1 ? " " : ""}
        </span>
      ))}
    </>
  );
}


/** The web chats chatrig runs on, at one size each: how a request goes, and the service's own tools, drawn with the
 *  service's own icons and named as the agent calls them. */
function Services({ w }: { w: Words['services'] }) {
  return (
    <div className="services">
      {w.cards.map((card) => (
        <Card key={card.key} className="service" surface="quiet" footer={<TextLink href={card.href}>{card.link}</TextLink>}>
          <div className="service__head">
            <BrandMark name={card.key as BrandKey} className="service__logo" />
            <h3 className="service__name">{card.name}</h3>
            <span className="service__meta">{card.meta}</span>
          </div>
          <p className="service__how">{rich(card.how)}</p>
          <p className="service__tools-label">{w.tools}</p>
          <ul className="service__tools">
            {card.tools.map((t) => (
              <li key={t.icon} className="tool">
                <BrandMark name={t.icon as BrandKey} className="tool__icon" />
                <span className="tool__label">{t.label}</span>
                <code className="tool__call">
                  {t.tool}
                  {t.arg ? <span> {t.arg}</span> : null}
                </code>
              </li>
            ))}
          </ul>
          <p className="service__note">{rich(card.note)}</p>
        </Card>
      ))}
      <div className="service-ghost">
        <Plus className="service-ghost__plus" aria-hidden="true" />
        <div className="service-ghost__words">
          <h3 className="service-ghost__name">{w.ghost.name}</h3>
          <p className="service-ghost__text">{rich(w.ghost.text)}</p>
        </div>
        <TextLink href={w.ghost.href}>{w.ghost.link}</TextLink>
      </div>
    </div>
  );
}

type Connect = { title: string; command: string; text: string; href: string; link: string };

/** The clients as a directory of rows, one per way to connect: what it is and its command on the left, the clients
 *  that speak it on the right, each with its own mark. */
function Clients({ w }: { w: Words['clients'] }) {
  return (
    <ul className="connects">
      {(['acp', 'api', 'shell'] as const).map((g) => {
        const group: Connect = w.groups[g];
        return (
          <li key={g} className="connect">
            <div className="connect__words">
              <h3 className="connect__title">
                {group.title} <code className="connect__command">{group.command}</code>
              </h3>
              <p className="connect__text">{rich(group.text)}</p>
              <TextLink href={group.href}>{group.link}</TextLink>
            </div>
            <ul className="client-grid">
              {CLIENTS.filter((c) => c.group === g).map((c) => (
                <li key={c.key} className="client">
                  <BrandMark name={c.mark} className="client__logo" />
                  <span className="client__name">{c.name}</span>
                </li>
              ))}
            </ul>
          </li>
        );
      })}
    </ul>
  );
}

/** The command under the actions, as on the social preview: the prompt sign in the brand amber. A press copies it,
 *  and the sign turns to a tick while the copy is fresh (Alloy: the control says it where the eye is). */
function Command({ w }: { w: Words["hero"] }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    void navigator.clipboard?.writeText(w.command).then(
      () => setCopied(true),
      () => undefined,
    );
  };
  return (
    <>
      <button type="button" className="hero__command al-state" aria-label={`${w.copy}: ${w.command}`} onClick={copy}>
        <span className="hero__prompt" aria-hidden="true">
          {copied ? <Check /> : "$"}
        </span>
        <code>{w.command}</code>
      </button>
      <span className="al-sr-only" aria-live="polite">
        {copied ? w.copied : ""}
      </span>
    </>
  );
}

/** The nav's bar, once it is on the page: the maker's link joins it there, beside the name. */
function useNavBar() {
  const [bar, setBar] = useState<Element | null>(null);
  useEffect(() => setBar(document.querySelector(".landing .al-marketing-nav__bar")), []);
  return bar;
}

/**
 * The foot, as aria2t and Noctis set theirs: the pairing and what the product is on the left; Product, Resources and
 * Contacts on the right, each link with its glyph; the legal line and the languages under a hairline.
 */
function SiteFooter({ w, lang }: { w: Words["footer"]; lang: Lang }) {
  const docs = (path = "") => localized(lang, `/docs${path}`);
  const columns = [
    {
      title: w.product,
      links: [
        { label: w.links.home, href: localized(lang, "/"), Icon: House },
        { label: w.links.install, href: "#install", Icon: Download },
        { label: w.links.docs, href: docs(), Icon: BookOpen },
        { label: w.links.changelog, href: `${REPO}/blob/main/CHANGELOG.md`, Icon: History },
      ],
    },
    {
      title: w.resources,
      links: [
        { label: w.links.security, href: docs("/security"), Icon: ShieldCheck },
        { label: w.links.license, href: `${REPO}/blob/main/LICENSE`, Icon: FileText },
        { label: w.links.contributing, href: `${REPO}/blob/main/CONTRIBUTING.md`, Icon: GitPullRequest },
      ],
    },
    {
      title: w.contacts,
      links: [
        { label: "GitHub", href: REPO, Icon: Github },
        { label: MAIL, href: `mailto:${MAIL}`, Icon: Mail },
      ],
    },
  ];
  return (
    <footer className="site-foot">
      <div className="site-foot__row">
        <div className="site-foot__brand">
          <p className="site-foot__pair">
            <a className="site-foot__home al-state" href={localized(lang, "/")}>
              <Lockup className="site-foot__lockup" />
            </a>
            <span className="nav-maker__x" aria-hidden="true">
              ×
            </span>
            <a className="nav-maker__link" href="https://c0nn3ct.info">
              c0nn3ct.info
            </a>
          </p>
          <p className="site-foot__about">{w.about}</p>
        </div>
        {columns.map((c) => (
          <nav key={c.title} className="site-foot__col" aria-label={c.title}>
            <p className="site-foot__title">{c.title}</p>
            <ul className="site-foot__list">
              {c.links.map(({ label, href, Icon }) => (
                <li key={label}>
                  <a className="site-foot__link" href={href}>
                    <Icon aria-hidden="true" />
                    <span dir="ltr">{label}</span>
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <div className="site-foot__bottom">
        <p className="site-foot__legal">{w.legal}</p>
        <nav className="site-foot__langs" aria-label={w.languages}>
          <Languages aria-hidden="true" />
          {[
            { code: "en", name: "English", href: "/" },
            { code: "ru", name: "Русский", href: "/ru" },
          ].map((l, i) => (
            <span key={l.code} className="site-foot__lang">
              {i ? <span aria-hidden="true">·</span> : null}
              <a className="site-foot__lang-link" href={l.href} hrefLang={l.code} lang={l.code} aria-current={l.code === lang ? "true" : undefined}>
                {l.name}
              </a>
            </span>
          ))}
        </nav>
      </div>
    </footer>
  );
}

export function Landing({ lang }: { lang: Lang }) {
  const w = WORDS[lang];
  const docs = (path = "") => localized(lang, `/docs${path}`);
  const bar = useNavBar();
  const stage = useRef<HTMLDivElement>(null);
  const body = (
    <div className="landing">
      <MarketingNav
        name={<Lockup className="landing__lockup" />}
        href={localized(lang, "/")}
        links={w.nav.links.map((l) => ({ ...l }))}
        skipTo="main"
        words={w.nav.words}
        actions={
          <>
            <Button variant="bare" size="lg" data-nav-quiet asChild>
              <Link to={docs()}>{w.nav.docs}</Link>
            </Button>
            <Button variant="ink" size="lg" asChild>
              <a href="#install">{w.nav.install}</a>
            </Button>
          </>
        }
      />

      {bar
        ? createPortal(
            // The pairing aria2t and Noctis wear: the product, a muted ×, and who made it, a link of its own.
            <span className="nav-maker">
              <span className="nav-maker__x" aria-hidden="true">
                ×
              </span>
              <a className="nav-maker__link" href="https://c0nn3ct.info">
                c0nn3ct.info
              </a>
            </span>,
            bar,
          )
        : null}

      <main id="main">
        <section className="hero" aria-labelledby="hero-h">
          <HeroScene stage={stage} />
          <div className="hero__words">
            <h1 id="hero-h" className="al-hero" aria-label={plain(w.hero.heading)}>
              <Rise text={w.hero.heading} />
            </h1>
            <p className="al-lead hero__lead">{rich(w.hero.lead)}</p>
            <div className="hero__actions">
              <Button variant="accent" size="lg" asChild>
                <a href="#install">{w.hero.install}</a>
              </Button>
              <Button
                variant="bare"
                size="lg"
                iconEnd={<ArrowUpRight />}
                asChild
              >
                <a href={REPO}>{w.hero.github}</a>
              </Button>
            </div>
            <Command w={w.hero} />
          </div>
          {/* When the hero stacks, the scene stands in this box under the copy. */}
          <div ref={stage} className="hero__stage" aria-hidden="true" />
          <div className="hero__product">
            <Demo w={w.demo} lang={lang} />
          </div>
        </section>

        <Band
          id="how"
          heading={rich(w.how.heading)}
          lead={rich(w.how.lead)}
          actions={<TextLink href={docs("/browser")}>{w.how.more}</TextLink>}
        >
          {/* The figure in the page's language; up to 600 wide, the same figure laid out top to bottom. */}
          <figure className="diagram">
            {(["light", "dark"] as const).map((t) => {
              const base = `/architecture${lang === "ru" ? "-ru" : ""}`;
              return (
                <a key={t} className={`only-${t}`} href={`${base}-${t}-2288.webp`}>
                  <picture>
                    <source
                      media="(max-width: 600px)"
                      srcSet={`${base}-narrow-${t}-440.webp 440w, ${base}-narrow-${t}-880.webp 880w`}
                      sizes="calc(100vw - 48px)"
                      width={440}
                      height={1464}
                    />
                    <img
                      src={`${base}-${t}-1144.webp`}
                      srcSet={`${base}-${t}-1144.webp 1144w, ${base}-${t}-2288.webp 2288w`}
                      sizes="(min-width: 1340px) 1260px, calc(100vw - 48px)"
                      alt={w.how.alt}
                      width={1144}
                      height={628}
                      loading="lazy"
                      decoding="async"
                    />
                  </picture>
                </a>
              );
            })}
          </figure>
        </Band>

        <Band
          id="agent"
          heading={rich(w.agent.heading)}
          lead={rich(w.agent.lead)}
          actions={
            <TextLink href={docs("/tools-and-permissions")}>
              {w.agent.docs}
            </TextLink>
          }
        >
          <AgentChapters w={w.agent} />
        </Band>

        <Band id="services" heading={rich(w.services.heading)} lead={rich(w.services.lead)}>
          <Services w={w.services} />
        </Band>

        <Band id="clients" heading={rich(w.clients.heading)} lead={rich(w.clients.lead)}>
          <Clients w={w.clients} />
        </Band>

        <Band id="safety" heading={rich(w.safety.heading)} lead={rich(w.safety.lead)}>
          <div className="safety">
            <dl className="facts">
              {w.safety.facts.map((f) => (
                <div key={f.title} className="fact">
                  <dt className="fact__title">{f.title}</dt>
                  <dd className="fact__text">{rich(f.text)}</dd>
                </div>
              ))}
            </dl>
            <Permissions w={w.safety.modes} />
          </div>
        </Band>

        <Band
          id="install"
          heading={rich(w.install.heading)}
          lead={rich(w.install.lead)}
          actions={
            <TextLink href={docs("/install")}>{w.install.docs}</TextLink>
          }
        >
          <Install w={w.install} lang={lang} />
        </Band>

        {/* The questions beside the way out, as Alloy's Landing template sets them: the heading, what they cover and
            where to ask the next one on the left; the questions as plain rows on the right, the first one open. */}
        <Band
          id="faq"
          className="faq"
          heading={w.faq.heading}
          lead={rich(w.faq.lead)}
          actions={
            <div className="faq__out">
              <p className="faq__out-text">{w.faq.out}</p>
              <a className="faq__link" href={`${REPO}/issues`}>
                <Github aria-hidden="true" />
                <span dir="ltr">github.com/c0nn3ct-info/chatrig</span>
              </a>
              <a className="faq__link" href={`mailto:${MAIL}`}>
                <Mail aria-hidden="true" />
                <span dir="ltr">{MAIL}</span>
              </a>
            </div>
          }
        >
          <DisclosureGroup label={w.faq.heading} look="plain" defaultValue={["0"]}>
            {w.faq.items.map((item, i) => (
              <Disclosure key={item.q} value={String(i)} title={item.q}>
                <p className="faq__a">{rich(item.a)}</p>
              </Disclosure>
            ))}
          </DisclosureGroup>
        </Band>

        <div className="closing-wrap">
          <ClosingBand
            className="closing"
            heading={w.closing.heading}
            line={rich(w.closing.line)}
            ground="plain"
            action={
              <Button variant="accent" size="lg" asChild>
                <a href="#install">{w.hero.install}</a>
              </Button>
            }
            secondary={<TextLink href={docs()}>{w.closing.docs}</TextLink>}
          />
        </div>
      </main>

      <SiteFooter w={w.footer} lang={lang} />
    </div>
  );
  return lang === "ru" ? (
    <AlloyProvider words={RU_WORDS}>{body}</AlloyProvider>
  ) : (
    body
  );
}
