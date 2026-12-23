import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { Integration } from '@prisma/client';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { CommentAutomationService } from '@gitroom/nestjs-libraries/database/prisma/comment-automation/comment-automation.service';
import { matchComment } from '@gitroom/nestjs-libraries/database/prisma/comment-automation/comment-automation.match';
import { LonLinkService } from '@gitroom/nestjs-libraries/database/prisma/comment-automation/lon-link.service';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { VideoBeadasDto } from '@gitroom/nestjs-libraries/dtos/video-beadas/video.beadas.dto';
import { probeMp4, VideoInfo } from '@gitroom/nestjs-libraries/upload/mp4.probe';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';

dayjs.extend(utc);

const LON_LINK_PLACEHOLDER = '{{lon_link}}';
const TITLE_PLACEHOLDER = '{{cim}}';

// A brand's channels. Lives in the VIDEO_BEADAS_KOTEGEK env JSON, keyed by brand: integration names are misleading
// (three Instagram accounts share one) and integration ids change on reconnect, so a channel is platform + internalId.
type Csatorna = {
  platform: string;
  internalId: string;
  // provider settings of the post; a "{{cim}}" value becomes the caption's first line
  beallitasok?: Record<string, any>;
};
type Koteg = {
  aktiv?: boolean;
  // daily publish slot, "HH:mm" in UTC
  idosav?: string;
  csatornak: Csatorna[];
  // termek value -> keyword of the account-level rule that has to be live for it; the post gets a copy of that rule
  // with the video's id on its links
  fiokKulcsszo?: Record<string, string>;
  // the brand's products get a post-scoped {{lon_link}} rule
  lonLink?: boolean;
  // posts are stored as drafts: Postora publishes nothing, the file only goes out for manual posting
  piszkozat?: boolean;
};

type Sablon = { publicReply: string[]; privateReply: string[] };

// Reply wording of the rule attached to a post; VIDEO_BEADAS_SABLONOK (JSON, same shape) overrides per template.
// "lon-termek" sends LON's whole message (links + checkout steps), so its private reply is the placeholder alone.
const ALAP_SABLONOK: Record<string, Sablon> = {
  'lon-termek': {
    publicReply: [
      'Szia! 😊 Köszönjük szépen a kommentet, elküldtük privátban, amit ígértünk!',
      'Szia 🌿 Köszönjük a kommentet, kiküldtük DM-ben, amit kértél!',
      'Szia! 💌 Köszönjük a kommentet, elküldtük üzenetben a linket, amit ígértünk!',
    ],
    privateReply: [LON_LINK_PLACEHOLDER],
  },
  'lon-landing': {
    publicReply: [
      'Ment a privát üzenet, nézd meg 💬',
      'Írtunk privátban, nézd meg az üzeneteid 💬',
      'Elküldtük privátban a részleteket 💬',
    ],
    privateReply: [
      `Szia, köszönöm, hogy jelezted. 😊\n\nItt találod a részleteket:\n${LON_LINK_PLACEHOLDER}`,
    ],
  },
};

type Szabaly = {
  sablon: string;
  kulcsszo: string;
  hatokor: 'poszt' | 'fiok';
  // account-level keyword only: whether a live rule answers the keyword right now
  el?: boolean;
};

// The variants of a stored reply; a plain string is one variant, like pickReplyVariant reads it.
const valtozatok = (stored: string | null | undefined): string[] => {
  if (!stored) return [];
  try {
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === 'string' && v) : [stored];
  } catch {
    return [stored];
  }
};

// Adds the video's utm parameters to every link of a reply, so the landing page can store which video sent the
// visitor. A link that already carries utm_content is left alone.
export const linkJelolo = (text: string, platform: string, csoport: string) =>
  text.replace(/https?:\/\/[^\s<>"']+/g, (raw) => {
    const veg = raw.match(/[.,;:!?)\]]+$/)?.[0] || '';
    const url = raw.slice(0, raw.length - veg.length);
    if (/[?&]utm_content=/.test(url)) return raw;
    const kettoskereszt = url.indexOf('#');
    const alap = kettoskereszt < 0 ? url : url.slice(0, kettoskereszt);
    const horgony = kettoskereszt < 0 ? '' : url.slice(kettoskereszt);
    return `${alap}${alap.includes('?') ? '&' : '?'}utm_source=${platform}&utm_medium=komment&utm_content=${csoport}${horgony}${veg}`;
  });
type Kihagyva = { platform: string; fiok: string; allapot: 'kihagyva'; ok: string };

// Stored as settings.beadas on every post of one submission. Post.group stays per post (deleting or editing by group
// would hit the sibling channels), so the daily collector joins the platforms of one video on `csoport`.
type BeadasMeta = {
  kulcs: string;
  csoport: string;
  marka: string;
  termek?: string;
  landingSlug?: string;
  szoveg: string;
  // the uploaded file: a sender that runs on the server reads it from the upload volume by this path
  media: { id: string; path: string };
  helyiVideoId?: string;
  driveFileId?: string;
  adatlap?: Record<string, unknown>;
  szabaly: Szabaly | null;
  tervezett: { platform: string; fiok: string }[];
  kihagyva: Kihagyva[];
  figyelmeztetesek: string[];
  piszkozat?: boolean;
};

const ADATLAP_MAX_BYTES = 20000;

const platformOf = (integration: Pick<Integration, 'providerIdentifier'>) =>
  integration.providerIdentifier.split('-')[0];
const fiokOf = (integration: Pick<Integration, 'profile' | 'name'>) =>
  integration.profile || integration.name;

// Why the platform would refuse this video at publish time, or null.
export const videoKorlatSertes = (
  video: VideoInfo,
  limits: { minDurationSeconds?: number; maxDurationSeconds?: number; vertical?: boolean }
): string | null => {
  const mp = Math.round(video.durationSeconds);
  if (limits.maxDurationSeconds && video.durationSeconds > limits.maxDurationSeconds) {
    return `a videó ${mp} mp, a csatorna maximuma ${limits.maxDurationSeconds} mp`;
  }
  if (limits.minDurationSeconds && video.durationSeconds < limits.minDurationSeconds) {
    return `a videó ${mp} mp, a csatorna minimuma ${limits.minDurationSeconds} mp`;
  }
  if (limits.vertical && video.width >= video.height) {
    return `a videó ${video.width}x${video.height}, a csatorna csak álló videót fogad`;
  }
  return null;
};

// The first future day whose slot has no post of the brand within an hour of it (posts drift to 17:05, 17:22).
export const kovetkezoSav = (idosav: string, foglalt: Date[], most: Date): string => {
  const [ora, perc] = idosav.split(':').map(Number);
  for (let nap = 0; nap < 366; nap++) {
    const sav = dayjs.utc(most).startOf('day').add(nap, 'day').add(ora * 60 + perc, 'minute');
    const szabad =
      sav.isAfter(dayjs.utc(most).add(10, 'minute')) &&
      !foglalt.some((d) => Math.abs(dayjs.utc(d).diff(sav, 'minute')) < 60);
    if (szabad) {
      return sav.toISOString();
    }
  }
  throw new InternalServerErrorException('Nem található szabad napi sáv egy éven belül.');
};

@Injectable()
export class VideoBeadasService {
  constructor(
    private _postsService: PostsService,
    private _integrationService: IntegrationService,
    private _integrationManager: IntegrationManager,
    private _commentAutomationService: CommentAutomationService,
    private _lonLinkService: LonLinkService,
    private _mediaService: MediaService
  ) {}

  async bead(orgId: string, body: VideoBeadasDto) {
    // a retry that arrives while the first call is still creating posts must not create a second set
    // the second lock is per brand: two videos submitted at once would otherwise pick the same free slot
    const zar = `video-beadas:${orgId}:${body.kulcs}`;
    const markaZar = `video-beadas:${orgId}:marka:${body.marka}`;
    if (!(await ioRedis.set(zar, '1', 'EX', 600, 'NX'))) {
      throw new ConflictException(
        'Ezzel a kulccsal éppen fut egy beadás. Várj egy percet, és ismételd meg ugyanezzel a kulccsal: a kész választ kapod vissza.'
      );
    }

    try {
      const korabbi = await this.korabbiValasz(orgId, body.kulcs);
      if (korabbi) {
        return korabbi;
      }
      if (!(await ioRedis.set(markaZar, '1', 'EX', 600, 'NX'))) {
        throw new ConflictException(
          `A(z) "${body.marka}" márkára éppen fut egy másik beadás. Várj egy percet, és ismételd meg ugyanezzel a kulccsal.`
        );
      }
      try {
        return await this.ujBeadas(orgId, body);
      } finally {
        await ioRedis.del(markaZar);
      }
    } finally {
      await ioRedis.del(zar);
    }
  }

  // The answer of an earlier call with this key, rebuilt from the posts it created; null when it created none.
  private async korabbiValasz(orgId: string, kulcs: string, hibak: Record<string, string> = {}) {
    const posts = (
      await this._postsService.getPostsBySettingsFragment(orgId, `"kulcs":"${kulcs}"`)
    ).filter((post) => this.settingsOf(post).beadas?.kulcs === kulcs);

    if (!posts.length) {
      return null;
    }

    const beadas: BeadasMeta = this.settingsOf(posts[0]).beadas;
    const utemezve = posts.map((post) => {
      const settings = this.settingsOf(post);
      const { fallback, ...linkSpec } = settings.commentRule?.lonLink || ({} as any);
      return {
        platform: platformOf(post.integration),
        fiok: fiokOf(post.integration),
        allapot: settings.beadas.piszkozat ? ('piszkozat' as const) : ('utemezve' as const),
        posztId: post.id,
        idopont: dayjs.utc(post.publishDate).toISOString(),
        szabaly: (settings.beadas.szabaly as Szabaly | null) || null,
        ...(settings.commentRule?.lonLink ? { linkSpec } : {}),
      };
    });

    // planned in the first call but without a post: its creation failed there, or the post was deleted since
    const elmaradt: Kihagyva[] = (beadas.tervezett || [])
      .filter((t) => !utemezve.some((u) => u.platform === t.platform && u.fiok === t.fiok))
      .map((t) => ({
        ...t,
        allapot: 'kihagyva' as const,
        ok:
          hibak[`${t.platform}/${t.fiok}`] ||
          'a poszt létrehozása a beadáskor nem sikerült, vagy a posztot azóta törölték',
      }));

    return {
      marka: beadas.marka,
      csoport: beadas.csoport,
      media: beadas.media,
      idopont: utemezve[0].idopont,
      csatornak: [...utemezve, ...elmaradt, ...(beadas.kihagyva || [])],
      figyelmeztetesek: beadas.figyelmeztetesek || [],
    };
  }

  private async ujBeadas(orgId: string, body: VideoBeadasDto) {
    const koteg = this.koteg(body.marka);
    const fiokKulcsszo = body.termek ? koteg.fiokKulcsszo?.[body.termek] : undefined;
    const sablonNev = fiokKulcsszo
      ? null
      : koteg.lonLink && body.landingSlug
      ? body.termek
        ? 'lon-termek'
        : 'lon-landing'
      : null;

    if (!fiokKulcsszo && !sablonNev) {
      const kulcsok = Object.keys(koteg.fiokKulcsszo || {}).map((k) => `"${k}"`);
      throw new BadRequestException(
        `A(z) "${body.marka}" márkánál a "termek" lehet: ${[
          ...kulcsok,
          ...(koteg.lonLink
            ? ['LON cikkszám a "landingSlug" mezővel együtt', 'vagy üres "termek" csak "landingSlug" mezővel']
            : []),
        ].join(', ')}. Kapott: termek=${JSON.stringify(body.termek ?? null)}, landingSlug=${JSON.stringify(
          body.landingSlug ?? null
        )}.`
      );
    }

    // every post of the submission carries a copy in its settings, so keep it small
    if (body.adatlap && Buffer.byteLength(JSON.stringify(body.adatlap)) > ADATLAP_MAX_BYTES) {
      throw new BadRequestException(`Az "adatlap" legfeljebb ${ADATLAP_MAX_BYTES} bájt lehet.`);
    }

    const media = await this.media(orgId, body.video);
    const video = await this.measure(media.path);

    if (body.idopont && !dayjs.utc(body.idopont).isAfter(dayjs.utc())) {
      throw new BadRequestException(
        `Az "idopont" (${body.idopont}) már elmúlt. Adj meg jövőbeli időpontot, vagy hagyd el, és a szerver a következő szabad sávot választja.`
      );
    }

    const integrations = await this._integrationService.getIntegrationsList(orgId);
    const kihagyva: Kihagyva[] = [];
    const csatornak: { csatorna: Csatorna; integration: Integration }[] = [];
    for (const csatorna of koteg.csatornak) {
      const integration = integrations.find(
        (i) => platformOf(i) === csatorna.platform && i.internalId === csatorna.internalId
      );
      if (!integration || integration.disabled || integration.refreshNeeded) {
        kihagyva.push({
          platform: csatorna.platform,
          fiok: integration ? fiokOf(integration) : csatorna.internalId,
          allapot: 'kihagyva',
          ok: integration
            ? 'a csatorna le van tiltva vagy újra kell csatlakoztatni a Postorában'
            : 'a csatorna nincs csatlakoztatva a Postorában',
        });
        continue;
      }
      csatornak.push({ csatorna, integration });
    }

    const date = body.idopont
      ? dayjs.utc(body.idopont).toISOString()
      : kovetkezoSav(
          koteg.idosav || '17:00',
          (
            await this._postsService.getPublishDatesForIntegrations(
              orgId,
              csatornak.map((c) => c.integration.id),
              dayjs.utc().startOf('day').toDate()
            )
          ).map((p) => p.publishDate),
          new Date()
        );

    const csoport = makeId(16);
    const lonSpec = sablonNev ? await this.lonSpec(sablonNev, body) : null;
    const kulcsszavak = sablonNev
      ? (process.env.VIDEO_BEADAS_LON_KULCSSZO || 'INFO')
          .split(',')
          .map((k) => k.trim())
          .filter(Boolean)
      : [fiokKulcsszo!];
    const figyelmeztetesek: string[] = [];
    if (!kulcsszavak.some((k) => body.felirat.toLowerCase().includes(k.toLowerCase()))) {
      figyelmeztetesek.push(
        `A feliratban nem szerepel a komment-kulcsszó ("${kulcsszavak[0]}"), így a nézők nem tudják, mit írjanak.`
      );
    }

    const commentIdentifiers = this._integrationManager.getCommentAutomationIdentifiers();
    const cim = body.felirat.split('\n')[0].trim().slice(0, 100);
    const kesz: { integration: Integration; post: any; szabaly: Szabaly | null }[] = [];

    for (const { csatorna, integration } of csatornak) {
      const label = { platform: csatorna.platform, fiok: fiokOf(integration) };
      const skip = (ok: string) => kihagyva.push({ ...label, allapot: 'kihagyva', ok });
      const provider = this._integrationManager.getSocialIntegration(integration.providerIdentifier);

      try {
        const sertes = provider?.videoLimits
          ? videoKorlatSertes(video, await provider.videoLimits(integration))
          : null;
        if (sertes) {
          skip(sertes);
          continue;
        }
      } catch (err: any) {
        // an unreadable limit must not cost the channel: the platform still checks at publish time
        figyelmeztetesek.push(
          `${label.platform}/${label.fiok}: a videókorlátot nem sikerült lekérdezni (${err?.message || err}), a poszt ellenőrzés nélkül lett ütemezve.`
        );
      }

      let szabaly: Szabaly | null = null;
      let commentRule: Record<string, any> | undefined;
      if (commentIdentifiers.includes(integration.providerIdentifier)) {
        if (sablonNev) {
          szabaly = { sablon: sablonNev, kulcsszo: kulcsszavak.join(', '), hatokor: 'poszt' };
          commentRule = {
            triggerSource: 'COMMENT',
            matchType: 'CONTAINS',
            triggers: kulcsszavak,
            ...this.sablon(sablonNev),
            lonLink: {
              ...lonSpec,
              fallback: await this.tartalekLink(lonSpec!, csatorna.platform, csoport),
            },
          };
        } else {
          const rules = await this._commentAutomationService.getRules(orgId, integration.id);
          const elo = matchComment(
            rules.filter((r) => r.active && !r.providerPostId && r.triggerSource === 'COMMENT'),
            fiokKulcsszo!
          );
          szabaly = { sablon: 'fiok', kulcsszo: fiokKulcsszo!, hatokor: 'fiok', el: !!elo };
          if (!elo) {
            figyelmeztetesek.push(
              `${label.platform}/${label.fiok}: nincs élő fiókszintű komment-szabály a(z) "${fiokKulcsszo}" kulcsszóra, a kommentekre nem megy válasz, amíg nincs beállítva.`
            );
          } else {
            // The post gets its own copy of the account rule, same wording, with the video's id on the DM's links.
            // A post rule is matched before the account one, so the comment still gets one answer.
            const eredeti = valtozatok(elo.privateReply);
            const privateReply = eredeti.map((text) => linkJelolo(text, csatorna.platform, csoport));
            const triggers = valtozatok(elo.triggers);
            if (privateReply.join() === eredeti.join()) {
              figyelmeztetesek.push(
                `${label.platform}/${label.fiok}: a(z) "${fiokKulcsszo}" fiókszintű szabály privát válaszában nincs link, ezért ennek a videónak az érdeklődői nem köthetők a videóhoz.`
              );
            } else if (privateReply.some((text) => text.length > 1000) || triggers.length > 50) {
              // over the rule limits the whole channel would be refused; the account rule answers instead
              figyelmeztetesek.push(
                `${label.platform}/${label.fiok}: a fiókszintű szabály a videó-azonosítóval túl hosszú lenne, a videó az általános linkkel megy (nem köthető a videóhoz).`
              );
            } else {
              szabaly = { sablon: 'fiok-masolat', kulcsszo: fiokKulcsszo!, hatokor: 'poszt', el: true };
              commentRule = {
                triggerSource: 'COMMENT',
                matchType: elo.matchType,
                triggers,
                publicReply: valtozatok(elo.publicReply),
                privateReply,
              };
            }
          }
        }
      }

      const post = {
        integration: { id: integration.id },
        value: [{ content: body.felirat, image: [{ id: media.id, path: media.path }] }],
        settings: {
          ...Object.fromEntries(
            Object.entries(csatorna.beallitasok || {}).map(([key, value]) => [
              key,
              value === TITLE_PLACEHOLDER ? cim : value,
            ])
          ),
          ...(commentRule ? { commentRule } : {}),
        },
      };

      // the same checks the dashboard and POST /posts run, but a failing channel is left out instead of failing the call
      const [check] = await this._postsService.validatePosts(orgId, [post]);
      const hiba = !check.valid
        ? `érvénytelen beállítás: ${check.settingsError}`
        : check.errors !== true
        ? `a platform nem fogadja a médiát: ${check.errors}`
        : check.tooLong
        ? `a felirat ${body.felirat.length} karakter, a csatorna maximuma ${check.maximumCharacters}`
        : null;
      if (hiba) {
        skip(hiba);
        continue;
      }

      kesz.push({ integration, post, szabaly });
    }

    const meta = (szabaly: Szabaly | null): BeadasMeta => ({
      kulcs: body.kulcs,
      csoport,
      marka: body.marka,
      termek: body.termek,
      landingSlug: body.landingSlug,
      szoveg: body.szoveg,
      media,
      helyiVideoId: body.helyiVideoId,
      driveFileId: body.driveFileId,
      ...(body.adatlap ? { adatlap: body.adatlap } : {}),
      szabaly,
      tervezett: kesz.map((k) => ({ platform: platformOf(k.integration), fiok: fiokOf(k.integration) })),
      kihagyva,
      figyelmeztetesek,
      ...(koteg.piszkozat ? { piszkozat: true } : {}),
    });

    const hibak: Record<string, string> = {};
    for (const { integration, post, szabaly } of kesz) {
      try {
        // the existing create path, one channel per call so a failure costs that channel only
        const mapped = await this._postsService.mapTypeToPost(
          {
            type: koteg.piszkozat ? 'draft' : 'schedule',
            date,
            shortLink: false,
            tags: [],
            posts: [{ ...post, settings: { ...post.settings, beadas: meta(szabaly) } }],
          } as any,
          orgId
        );
        const created = await this._postsService.createPost(orgId, mapped, 'API');
        if (!created.length) {
          throw new Error('a Postora nem hozott létre posztot');
        }
      } catch (err: any) {
        const message = err?.response?.message || err?.message || err;
        hibak[`${platformOf(integration)}/${fiokOf(integration)}`] = `a poszt létrehozása nem sikerült: ${[]
          .concat(message)
          .join('; ')}`;
      }
    }

    return (
      (await this.korabbiValasz(orgId, body.kulcs, hibak)) || {
        marka: body.marka,
        csoport,
        media,
        idopont: date,
        csatornak: [
          ...kesz.map(({ integration }) => ({
            platform: platformOf(integration),
            fiok: fiokOf(integration),
            allapot: 'kihagyva' as const,
            ok: hibak[`${platformOf(integration)}/${fiokOf(integration)}`],
          })),
          ...kihagyva,
        ],
        figyelmeztetesek,
      }
    );
  }

  private settingsOf(post: { settings: string | null }) {
    try {
      return JSON.parse(post.settings || '{}');
    } catch {
      return {};
    }
  }

  private koteg(marka: string): Koteg {
    let kotegek: Record<string, Koteg>;
    try {
      kotegek = JSON.parse(process.env.VIDEO_BEADAS_KOTEGEK || '');
    } catch {
      throw new InternalServerErrorException(
        'A VIDEO_BEADAS_KOTEGEK szerverbeállítás hiányzik vagy nem érvényes JSON, a videó-beadás nincs beállítva.'
      );
    }

    const koteg = kotegek[marka];
    if (!koteg?.csatornak?.length) {
      throw new BadRequestException(
        `Ismeretlen "marka": "${marka}". Választható: ${Object.keys(kotegek).join(', ')}.`
      );
    }
    if (koteg.aktiv === false) {
      throw new BadRequestException(
        `A(z) "${marka}" köteg ki van kapcsolva a szerveren (VIDEO_BEADAS_KOTEGEK, "aktiv": false).`
      );
    }
    return koteg;
  }

  private sablon(nev: string): Sablon {
    let felul: Record<string, Partial<Sablon>> = {};
    try {
      felul = JSON.parse(process.env.VIDEO_BEADAS_SABLONOK || '{}');
    } catch {
      throw new InternalServerErrorException('A VIDEO_BEADAS_SABLONOK szerverbeállítás nem érvényes JSON.');
    }

    const sablon = { ...ALAP_SABLONOK[nev], ...(felul[nev] || {}) };
    // without the placeholder the rule would answer with no link at all
    if (!sablon.privateReply.some((text) => text.includes(LON_LINK_PLACEHOLDER))) {
      throw new InternalServerErrorException(
        `A(z) "${nev}" sablon privát válaszából hiányzik a ${LON_LINK_PLACEHOLDER} helyőrző (VIDEO_BEADAS_SABLONOK).`
      );
    }
    return sablon;
  }

  // The rule's link spec, checked against LON's own lists: the publish hook swallows an incomplete or unknown spec,
  // which would leave the post without a rule and nobody noticing.
  private async lonSpec(sablonNev: string, body: VideoBeadasDto) {
    const options = await this._lonLinkService.getOptions().catch((err) => {
      throw new BadGatewayException(
        `A LON link-szolgáltatás nem érhető el (${err?.message || err}). Semmi nem jött létre, ismételd meg később ugyanezzel a kulccsal.`
      );
    });

    if (!options.landingPages.some((l) => l.slug === body.landingSlug)) {
      throw new BadRequestException(
        `Ismeretlen "landingSlug": "${body.landingSlug}". Választható: ${options.landingPages
          .map((l) => l.slug)
          .join(', ')}.`
      );
    }

    if (sablonNev === 'lon-landing') {
      return { type: 'landing' as const, landingSlug: body.landingSlug };
    }

    if (!options.products.some((p) => p.sku === body.termek)) {
      throw new BadRequestException(
        `Ismeretlen LON cikkszám a "termek" mezőben: "${body.termek}". A cikkszámokat a GET /public/v1/comment-automation/lon/options adja vissza.`
      );
    }
    if (body.szponzorId && !options.sponsors.some((sp) => sp.id === body.szponzorId)) {
      throw new BadRequestException(
        `Ismeretlen "szponzorId": ${body.szponzorId}. Választható: ${options.sponsors
          .map((sp) => `${sp.id} (${sp.name})`)
          .join(', ')}.`
      );
    }
    const distributorId = body.szponzorId || Number(process.env.VIDEO_BEADAS_LON_SZPONZOR_ID);
    if (!distributorId) {
      throw new InternalServerErrorException(
        'A VIDEO_BEADAS_LON_SZPONZOR_ID szerverbeállítás hiányzik, termékes videó nem adható be.'
      );
    }
    return {
      type: 'message' as const,
      landingSlug: body.landingSlug,
      productSku: body.termek,
      distributorId,
    };
  }

  // What the rule sends if LON is down when a comment arrives. Minted now, while a failure can still stop the call.
  private async tartalekLink(spec: Record<string, any>, platform: string, csoport: string) {
    try {
      const link = await this._lonLinkService.generateLink(
        { ...spec, source: platform, medium: 'komment', content: csoport } as any,
        8000
      );
      // LonLinkSpecDto caps the fallback at 1000 characters
      const value = link.message && link.message.length <= 1000 ? link.message : link.shortUrl;
      if (!value) {
        throw new Error('üres válasz');
      }
      return value;
    } catch (err: any) {
      throw new BadGatewayException(
        `A LON nem adott tartalék linket (${err?.message || err}). Semmi nem jött létre, ismételd meg később ugyanezzel a kulccsal.`
      );
    }
  }

  // The upload the video refers to, by media id or by its path. A URL without a Media row of this organization is
  // refused, so the server only ever measures and publishes its own uploads.
  private async media(orgId: string, video: string) {
    const media = /^https?:\/\//i.test(video)
      ? await this._mediaService.getMediaByPath(orgId, video)
      : await this._mediaService.getMediaById(video);

    if (!media || media.organizationId !== orgId || media.deletedAt) {
      throw new BadRequestException(
        `A "video" (${video}) nem a Postorába feltöltött média. Töltsd fel a videót a POST /public/v1/upload (vagy /upload-from-url) végponton, és az ott kapott id-t vagy path-t add meg.`
      );
    }
    if (!/\.mp4$/i.test(media.path)) {
      throw new BadRequestException(`A "video" nem mp4 fájl (${media.path}). Csak mp4 videó adható be.`);
    }
    return { id: media.id, path: media.path };
  }

  private async measure(path: string) {
    try {
      const video = await probeMp4(path);
      if (!video.durationSeconds || !video.width || !video.height) {
        throw new Error('hiányzó hossz vagy képméret');
      }
      return video;
    } catch (err: any) {
      throw new BadRequestException(
        `A videót nem sikerült megmérni (${err?.message || err}): ${path}. Ellenőrizd, hogy a fájl ép mp4, és elérhető.`
      );
    }
  }
}
