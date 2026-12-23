import {
  IsDateString,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';

// One call that schedules a finished video on every channel of a brand ("köteg"). The caller only says what the video
// is; channels, per-platform checks, the publish slot and the comment rule are decided on the server. Error messages
// are Hungarian on purpose: the callers are the owner's Hungarian-language agents.
export class VideoBeadasDto {
  @IsString({ message: 'A "marka" kötelező szöveg (pl. lon, vzs_hu, vzs_en, sara).' })
  @IsNotEmpty({ message: 'A "marka" kötelező (pl. lon, vzs_hu, vzs_en, sara).' })
  marka: string;

  @IsString({ message: 'A "video" kötelező: feltöltött média id vagy a Postorába feltöltött mp4 URL-je.' })
  @IsNotEmpty({ message: 'A "video" kötelező: feltöltött média id vagy a Postorába feltöltött mp4 URL-je.' })
  video: string;

  // what is said in the video; stored with the posts for the daily collector, never published
  @IsString({ message: 'A "szoveg" kötelező: a videóban elhangzó szöveg.' })
  @IsNotEmpty({ message: 'A "szoveg" kötelező: a videóban elhangzó szöveg.' })
  szoveg: string;

  @IsString({ message: 'A "felirat" kötelező: a poszt szövege (caption). A szerver nem talál ki feliratot.' })
  @IsNotEmpty({ message: 'A "felirat" kötelező: a poszt szövege (caption). A szerver nem talál ki feliratot.' })
  felirat: string;

  // a product SKU (with landingSlug), or one of the brand's account-level keys such as "alimo" / "uzleti"
  @IsString({ message: 'A "termek" szöveg: cikkszám, vagy a márka fiókszintű kulcsa (pl. alimo, uzleti).' })
  @IsOptional()
  termek?: string;

  @IsString({ message: 'A "landingSlug" szöveg (a LON landing oldal azonosítója).' })
  @IsOptional()
  landingSlug?: string;

  // LON sponsor of a product video's link; the server default (VIDEO_BEADAS_LON_SZPONZOR_ID) when left out
  @IsInt({ message: 'A "szponzorId" egész szám (a LON szponzor azonosítója), vagy hagyd el az alapértelmezetthez.' })
  @IsOptional()
  szponzorId?: number;

  @IsDateString({}, { message: 'Az "idopont" ISO dátum legyen (pl. 2026-12-24T17:00:00Z), vagy hagyd el.' })
  @IsOptional()
  idopont?: string;

  // idempotency key: the same key always answers with the posts of the first call
  @Matches(/^[A-Za-z0-9-]{8,100}$/, {
    message: 'A "kulcs" kötelező ismétlésvédelmi kulcs: 8-100 karakter, csak betű, szám és kötőjel (pl. egy UUID).',
  })
  kulcs: string;

  @IsString({ message: 'A "helyiVideoId" szöveg.' })
  @MaxLength(200, { message: 'A "helyiVideoId" legfeljebb 200 karakter.' })
  @IsOptional()
  helyiVideoId?: string;

  @IsString({ message: 'A "driveFileId" szöveg.' })
  @MaxLength(200, { message: 'A "driveFileId" legfeljebb 200 karakter.' })
  @IsOptional()
  driveFileId?: string;

  // the editing tool's fact sheet of the video (length, cuts, hook title, decorations, music...); stored with the
  // posts for the daily collector, never published. Size is capped in the service.
  @IsObject({ message: 'Az "adatlap" JSON objektum legyen (a videó adatai), vagy hagyd el.' })
  @IsOptional()
  adatlap?: Record<string, unknown>;
}
