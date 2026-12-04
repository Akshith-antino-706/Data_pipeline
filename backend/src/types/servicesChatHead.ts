/**
 * Type-only shapes for ChatHeadV1Service (ChatHead v1 WhatsApp broadcast API).
 */

/** One broadcast recipient; `vars` are extra per-recipient template variables. */
export interface ChatHeadContact {
  phone?: string | null;
  name?: string | null;
  vars?: Record<string, unknown> | null;
}

/** data_files row returned by buildAndSaveDataFile. */
export interface ChatHeadDataFile {
  id: number;
  filename: string;
  content: string;
  /** Rows whose header image (`img`) was filled from the template/global default. */
  mediaFilled?: number;
  /** Carousel card images (`c{i}_media`) filled from the template's cards. */
  cardMediaFilled?: number;
}

/** Options for buildAndSaveDataFile (a bare string is still accepted as the filename). */
export interface BuildDataFileOptions {
  filename?: string | null;
  /** Header image used for rows that carry no `img`, e.g. the template's own artwork. */
  defaultMedia?: string | null;
  /** The node's own header image (an http link): set as `img` on EVERY row, over any row value. */
  headerMedia?: string | null;
  /** Carousel card images in card order (shorthand for `carousel` with no button URLs). */
  cardMedia?: string[] | null;
  /** Carousel template → rows get c{i}_media (+ c{i}_{j}_url, + the template's vars), no `img`. */
  carousel?: CarouselSpec | null;
}

/** One carousel card as a send needs it: its image and, per button, the url_dynamic suffix. */
export interface CarouselCardSpec {
  media: string;
  /** Index j = button j on the card; a string only for url_dynamic buttons, else null. */
  urls: (string | null)[];
}

/** Everything the .data builder needs to write a carousel row (numbered from 0). */
export interface CarouselSpec {
  cards: CarouselCardSpec[];
  /** The template's own body variable names, copied from each row's vars when set. */
  vars: string[];
}

/** A button on a card, as templates/get returns it. */
export interface WaTemplateCardButton {
  index: number;
  type: string;
  subType: string;
  text: string;
  value: string;
  /** url_dynamic — the row must carry c{i}_{j}_url. */
  dynamic: boolean;
}

/** A carousel card, as templates/get returns it. */
export interface WaTemplateCard {
  index: number;
  headerFormat: string;
  /** media_link as ChatHead returns it — a public URL, or a Meta upload handle on older templates. */
  media: string | null;
  mediaIsUrl: boolean;
  body: string;
  buttons: WaTemplateCardButton[];
}

/** ChatHead account/templates/get, cut down to what a send and the journey editor need. */
export interface WaTemplateDetails {
  id: number;
  name: string;
  channel: number | null;
  formate: string;
  metaStatus: string | null;
  vars: string[];
  /** Top-level buttons (standard templates). A url_dynamic one needs a value at send time. */
  buttons: WaTemplateCardButton[];
  cards: WaTemplateCard[];
}

/** ChatHead single-send (one recipient, GET /apis/send/<number>/). */
export interface ChatHeadSingleSendArgs {
  /** The WhatsApp number of the channel — it is part of the URL path, not a parameter. */
  number: string;
  phone: string;
  /** template_code (not the display name). */
  templateCode: string;
  /** Body variables, in the template's own order (template_vars[]). */
  templateVars?: string[];
  /** Button variables (template_button_vars[]), e.g. a url_dynamic path. */
  buttonVars?: string[];
}

export type ChatHeadSingleSendResult = { ok: true; wamid: string | null; error?: undefined } | { ok: false; error: string; wamid?: undefined };

/** Per-card overrides a journey WhatsApp node stores (index = card index). Empty → use the template's. */
export interface WaCardOverride {
  media?: string | null;
  /** Button index → url_dynamic suffix. */
  urls?: Record<string, string | null> | null;
}

/** JSON body returned by ChatHead's upload / broadcast endpoints. */
export interface ChatHeadV1Response {
  status?: string;
  msg?: string;
  data?: { name?: string; broadcast_id?: string | number };
  error?: string;
}

export interface ChatHeadUploadResult {
  ok: boolean;
  response: string;
  parsed: ChatHeadV1Response | null;
  chatheadFilename: string | null;
}

export interface CreateBroadcastArgs {
  dataFileId: number;
  dataFilename: string;
  channelId: number;
  channelName?: string | null;
  templateId: number;
  templateName?: string | null;
  name: string;
  sendTime: Date | string;
}

export interface CreateBroadcastResult {
  id: number;
  status: string;
  chatheadBroadcastId: string | number | null;
  raw: string | ChatHeadV1Response | null;
}

export interface SendBroadcastArgs extends Omit<CreateBroadcastArgs, 'dataFileId' | 'dataFilename'> {
  contacts: ChatHeadContact[];
  filename?: string | null;
  /** Explicit header image; when absent the template's own header image is looked up. */
  defaultMedia?: string | null;
  /** The node's own header image: every row's `img`, over row values and the template's image.
   *  Ignored for a carousel. A value that isn't an http(s) link is ignored. */
  headerMedia?: string | null;
  /** Carousel card images in card order (shorthand for `carousel` with no button URLs). */
  cardMedia?: string[] | null;
  /** Carousel template → rows get c{i}_media (+ c{i}_{j}_url), no header lookup. */
  carousel?: CarouselSpec | null;
}

export interface SendBroadcastResult {
  success: boolean;
  stage?: string;
  error?: string;
  broadcast?: CreateBroadcastResult;
  dataFileId: number;
}
