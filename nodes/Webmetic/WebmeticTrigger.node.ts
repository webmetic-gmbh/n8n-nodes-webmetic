import { createHmac, timingSafeEqual } from "crypto";
import {
  IDataObject,
  IHookFunctions,
  INodeType,
  INodeTypeDescription,
  IWebhookFunctions,
  IWebhookResponseData,
  JsonObject,
  NodeApiError,
  NodeConnectionTypes,
  NodeOperationError,
  sleep,
} from "n8n-workflow";

const BASE_URL = "https://hub.webmetic.de";
// A signature older or newer than this is refused (replay protection)
const TOLERANCE_SECONDS = 300;

interface HubEndpoint {
  id: string;
  url: string;
  secret?: string;
}

interface HubEvent {
  id?: string;
  type?: string;
  created_at?: string;
  test?: boolean;
  website?: string;
  data?: {
    company?: IDataObject;
    visit?: (IDataObject & { timestamp?: string }) | null;
    segment?: IDataObject | null;
    truncated?: boolean;
  };
}

const dashboardLink = (query: string, text: string) =>
  `<a href="https://app.webmetic.de/${query}" target="_blank">${text}</a>`;

/** What happened and how to fix it, for the hub's status and error code. */
function explain(status: number, code: string, detail: JsonObject): [string, string] {
  if (["API_KEY_MISSING", "API_KEY_INVALID", "API_KEY_NOT_FOUND"].includes(code)) {
    return [
      "Webmetic does not recognize this API key",
      `Use the Visitor Intelligence key from ${dashboardLink("?menu=api_details", "API keys")} in your Webmetic dashboard.`,
    ];
  }
  if (code === "WEBSITE_NOT_AUTHORIZED") {
    return [
      `${detail.website ?? "This website"} is not in your Webmetic account`,
      "Enter the main domain as shown under Menu > Websites in your Webmetic dashboard (for example example.com), without https:// and without www. Leave Websites empty to receive events for all websites of your account.",
    ];
  }
  if (code === "WEBHOOK_LIMIT_REACHED") {
    return [
      "Your Webmetic account has reached its number of webhooks",
      `Remove a webhook you no longer need under ${dashboardLink("?menu=webhooks", "Integrations > Webhooks")} in your Webmetic dashboard, then activate this workflow again.`,
    ];
  }
  if (code === "SEGMENT_REQUIRED") {
    return [
      "The Segment Entered event needs a segment",
      "Enter the ID of the segment, or remove Segment Entered from the events.",
    ];
  }
  if (code === "SEGMENT_NOT_FOUND") {
    return [
      "Webmetic knows no segment with this ID",
      "Open the segment in your Webmetic dashboard and copy its ID from the address bar.",
    ];
  }
  if (code === "SEGMENT_WEBSITE") {
    return [
      "The segment belongs to another website",
      `Add ${detail.website ?? "the segment's website"} to Websites, or leave Websites empty.`,
    ];
  }
  if (["INVALID_URL", "PRIVATE_ADDRESS", "UNRESOLVABLE_HOST"].includes(code)) {
    return [
      "Webmetic cannot reach this n8n webhook address",
      "Webmetic sends events to public https addresses only. Run this workflow on an n8n instance with a public https URL (n8n Cloud, or a server with WEBHOOK_URL set to its https address). Test webhooks on localhost cannot be reached.",
    ];
  }
  if (status === 429) {
    return [
      "Too many requests to Webmetic",
      "Webmetic allows one request per second. Try again in a moment.",
    ];
  }
  return [
    `Webmetic answered with status ${status}`,
    String(detail.message ?? code ?? ""),
  ];
}

/** One request to the hub with the account's key; hub errors become readable node errors. */
async function hubRequest(
  this: IHookFunctions,
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: IDataObject,
): Promise<IDataObject> {
  const response = await this.helpers.httpRequestWithAuthentication.call(this, "webmeticApi", {
    method,
    url: `${BASE_URL}${path}`,
    headers: { Accept: "application/json" },
    body,
    json: true,
    ignoreHttpStatusErrors: true,
    returnFullResponse: true,
  });
  const status = response.statusCode as number;
  if (status < 400) {
    return (response.body ?? {}) as IDataObject;
  }
  let errorBody = response.body as unknown;
  if (typeof errorBody === "string") {
    try {
      errorBody = JSON.parse(errorBody);
    } catch {
      errorBody = { message: errorBody };
    }
  }
  const json = (errorBody ?? {}) as JsonObject;
  const raw = json.detail;
  const detail = (raw && typeof raw === "object" ? raw : {}) as JsonObject;
  const code = String(typeof raw === "string" ? raw : (detail.error ?? json.error ?? ""));
  const [message, description] = explain(status, code, detail);
  throw new NodeApiError(this.getNode(), json, {
    message,
    description,
    httpCode: String(status),
  });
}

function parseWebsites(value: string): string[] {
  return value
    .split(/[,\n]/)
    .map((website) => website.trim().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""))
    .filter((website) => website.length > 0);
}

/**
 * Webmetic-Signature: t=<unix>,v1=<hex>[,v1=<hex>] with v1 = HMAC-SHA256 over
 * "<t>.<raw body>". Any matching v1 counts (two during a secret rotation).
 */
export function verifySignature(
  header: string,
  body: string,
  secret: string,
  now: number = Math.floor(Date.now() / 1000),
): boolean {
  let timestamp: number | undefined;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key === "t" && /^\d+$/.test(value)) {
      timestamp = Number(value);
    } else if (key === "v1" && /^[0-9a-f]+$/i.test(value)) {
      signatures.push(value);
    }
  }
  if (timestamp === undefined || signatures.length === 0) return false;
  if (Math.abs(now - timestamp) > TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
  return signatures.some((signature) => {
    const given = Buffer.from(signature, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/** The output item: the company's fields on top, the rest of the event next to them. */
export function toItem(event: HubEvent): IDataObject {
  const data = event.data ?? {};
  const visit = data.visit ?? null;
  return {
    ...(data.company ?? {}),
    event: event.type,
    event_id: event.id,
    website: event.website,
    occurred_at: visit?.timestamp ?? event.created_at,
    test: event.test === true,
    visit,
    segment: data.segment ?? null,
  };
}

export class WebmeticTrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: "Webmetic Trigger",
    name: "webmeticTrigger",
    icon: { light: "file:webmetic.svg", dark: "file:webmetic-dark.svg" },
    group: ["trigger"],
    version: 1,
    subtitle: '={{$parameter["events"].join(", ")}}',
    description: "Starts the workflow when a company visits your website",
    eventTriggerDescription: "Webmetic sends a sample company in a few seconds",
    activationMessage: "Webmetic now sends new visits to this workflow, usually within two minutes.",
    defaults: {
      name: "Webmetic Trigger",
    },
    inputs: [],
    outputs: [NodeConnectionTypes.Main],
    credentials: [
      {
        name: "webmeticApi",
        required: true,
      },
    ],
    webhooks: [
      {
        name: "default",
        httpMethod: "POST",
        responseMode: "onReceived",
        path: "webhook",
      },
    ],
    properties: [
      {
        displayName:
          `Webmetic registers this webhook itself when the workflow is activated and removes it when the workflow is deactivated. Events reach public https addresses only. To test, click Execute step: Webmetic sends a sample company within seconds.`,
        name: "setupNotice",
        type: "notice",
        default: "",
      },
      {
        displayName: "Events",
        name: "events",
        type: "multiOptions",
        required: true,
        default: ["company.identified"],
        description: "Which happenings start the workflow",
        options: [
          {
            name: "Company Identified",
            value: "company.identified",
            description: "A company visits your website for the first time (once per company)",
          },
          {
            name: "Company Returned",
            value: "company.returned",
            description: "A company Webmetic already knows visits again (once per visit)",
          },
          {
            name: "Intensive Visit",
            value: "company.intensive_visit",
            description: "A visit of 30 seconds or more (once per visit)",
          },
          {
            name: "Segment Entered",
            value: "segment.entered",
            description: "A company newly matches a segment of your Webmetic dashboard (once per company)",
          },
        ],
      },
      {
        displayName: "Websites",
        name: "websites",
        type: "string",
        default: "",
        placeholder: "example.com, shop.example.com",
        description:
          "Websites of your Webmetic account to receive events for, separated by commas. Leave empty for all websites. Use the main domain as shown under Menu > Websites in your Webmetic dashboard, without https:// and without www.",
      },
      {
        displayName: "Segment ID",
        name: "segmentId",
        type: "string",
        default: "",
        displayOptions: {
          show: {
            events: ["segment.entered"],
          },
        },
        description:
          "The segment that fires Segment Entered. Open the segment in your Webmetic dashboard and copy its ID from the address bar. The segment's website must be among the websites above (or Websites left empty).",
      },
    ],
  };

  webhookMethods = {
    default: {
      async checkExists(this: IHookFunctions): Promise<boolean> {
        const data = this.getWorkflowStaticData("node");
        if (!data.webhookId) {
          return false;
        }
        const result = await hubRequest.call(this, "GET", "/webhooks");
        const webhookUrl = this.getNodeWebhookUrl("default");
        const endpoints = (result.webhooks ?? []) as HubEndpoint[];
        const exists = endpoints.some(
          (endpoint) => endpoint.id === data.webhookId && endpoint.url === webhookUrl,
        );
        if (!exists) {
          // Removed in the dashboard, or the n8n address changed: register again
          delete data.webhookId;
          delete data.webhookSecret;
        }
        return exists;
      },

      async create(this: IHookFunctions): Promise<boolean> {
        const webhookUrl = this.getNodeWebhookUrl("default") as string;
        const events = this.getNodeParameter("events") as string[];
        const websites = parseWebsites(this.getNodeParameter("websites", "") as string);
        const segmentId = (this.getNodeParameter("segmentId", "") as string).trim();
        const workflowName = this.getWorkflow().name ?? "workflow";
        const body: IDataObject = {
          url: webhookUrl,
          events,
          source: "n8n",
          description: `n8n: ${workflowName}`.slice(0, 200),
        };
        if (websites.length > 0) {
          body.websites = websites;
        }
        if (segmentId) {
          body.segment_id = segmentId;
        }
        const created = (await hubRequest.call(this, "POST", "/webhooks", body)) as unknown as HubEndpoint;
        if (!created.id || !created.secret) {
          // Without the secret every event would be refused with 401
          if (created.id) {
            await hubRequest.call(this, "DELETE", `/webhooks/${created.id}`);
          }
          throw new NodeOperationError(this.getNode(), "Webmetic did not return a webhook secret", {
            description: "Activate the workflow again. If this keeps happening, contact Webmetic support.",
          });
        }
        const data = this.getWorkflowStaticData("node");
        data.webhookId = created.id;
        // The secret is returned once; it stays with the workflow to check every event
        data.webhookSecret = created.secret;
        if (this.getActivationMode() === "manual") {
          // Listening for a test event: Webmetic sends one sample company (test: true).
          // Not awaited and a moment later, so n8n already listens when it arrives.
          const event = events[0] ?? "company.identified";
          void sleep(1500)
            .then(() => hubRequest.call(this, "POST", `/webhooks/${created.id}/test`, { event }))
            .catch(() => undefined);
        }
        return true;
      },

      async delete(this: IHookFunctions): Promise<boolean> {
        const data = this.getWorkflowStaticData("node");
        if (data.webhookId) {
          try {
            await hubRequest.call(this, "DELETE", `/webhooks/${data.webhookId}`);
          } catch (error) {
            // Already gone in the dashboard: nothing to remove
            if ((error as NodeApiError).httpCode !== "404") {
              return false;
            }
          }
        }
        delete data.webhookId;
        delete data.webhookSecret;
        return true;
      },
    },
  };

  async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
    const request = this.getRequestObject();
    const response = this.getResponseObject();
    const data = this.getWorkflowStaticData("node");
    const secret = data.webhookSecret as string | undefined;
    const header = this.getHeaderData()["webmetic-signature"];
    // The signature covers the bytes Webmetic sent. n8n keeps them in rawBody;
    // without it (older n8n) the parsed body is serialized again, which only
    // matches while the number and key formatting is the same.
    const raw = request.rawBody;
    const body = Buffer.isBuffer(raw) ? raw.toString("utf8") : JSON.stringify(this.getBodyData());

    if (!secret || typeof header !== "string" || !verifySignature(header, body, secret)) {
      response.status(401).json({ error: "invalid_signature" });
      return { noWebhookResponse: true };
    }

    const event = this.getBodyData() as unknown as HubEvent;
    return {
      workflowData: [this.helpers.returnJsonArray([toItem(event)])],
    };
  }
}
