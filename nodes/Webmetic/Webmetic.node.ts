import {
  IExecuteSingleFunctions,
  IN8nHttpFullResponse,
  INodeExecutionData,
  INodeRequestOutput,
  INodeType,
  INodeTypeDescription,
  JsonObject,
  NodeApiError,
  NodeConnectionTypes,
} from "n8n-workflow";

const dashboardLink = (query: string, text: string) =>
  `<a href="https://app.webmetic.de/${query}" target="_blank">${text}</a>`;

/** What happened and how to fix it, for the API's status and error code. */
function explain(status: number, code: string, detail: JsonObject): [string, string] {
  if (["API_KEY_MISSING", "API_KEY_INVALID", "API_KEY_NOT_FOUND"].includes(code)) {
    return [
      "Webmetic does not recognize this API key",
      `Use the Visitor Intelligence key from ${dashboardLink("?menu=api_details", "API keys")} in your Webmetic dashboard.`,
    ];
  }
  if (code === "API_KEY_NOT_AUTHORIZED") {
    return [
      "This domain is not in your Webmetic account",
      "Enter the main domain as shown under Menu > Websites in your Webmetic dashboard (for example example.com), without https:// and without www. This also applies if the tracking code runs on a subdomain.",
    ];
  }
  if (code === "INVALID_DATE") {
    return [
      "Webmetic cannot read this date",
      String(detail.message ?? "Use an ISO date such as 2026-10-01 or a relative value such as -7 days."),
    ];
  }
  if (code === "CONTACTS_SETUP_REQUIRED") {
    return [
      "The contact setup in Webmetic is missing",
      `Contacts need a one-time setup: ${dashboardLink("?menu=icp_settings", "open the contact setup")}, choose your target group and confirm. This also unlocks your welcome credits.`,
    ];
  }
  if (code === "COMPANY_NOT_IDENTIFIED") {
    return [
      "This company has not visited your website",
      "Contacts are available for companies Webmetic identified on your website. Use the Company ID from a Webmetic visits node.",
    ];
  }
  if (code === "ACCOUNT_NOT_ELIGIBLE") {
    return [
      "Your Webmetic account cannot use contacts at the moment",
      `This happens for example after a cancellation. Check your plan in the ${dashboardLink("", "Webmetic dashboard")}.`,
    ];
  }
  if (code === "FEATURE_DISABLED") {
    return [
      "Contacts are not enabled for your account",
      "Your provider has turned this feature off. Please contact them.",
    ];
  }
  if (code === "COMPANY_WITHOUT_WEBSITE") {
    return [
      "Webmetic knows no website for this company",
      "Without a website there is nobody to search for at this company.",
    ];
  }
  if (code === "PLAN_REQUIRED") {
    return [
      "Your Webmetic plan does not include this",
      String(detail.message ?? `Check your plan in the ${dashboardLink("", "Webmetic dashboard")}.`),
    ];
  }
  if (code === "SEARCH_LIMIT_REACHED") {
    const used =
      detail.used != null && detail.limit != null
        ? `This account has used ${detail.used} of ${detail.limit} new contact searches in the last ${detail.window_days ?? 30} days. `
        : "";
    return [
      "Contact search limit reached for this Webmetic account",
      `${used}Running the workflow again will not help. Companies already searched stay available, and each revealed contact adds 5 more searches. Check your plan in the ${dashboardLink("", "Webmetic dashboard")} or let the workflow search fewer companies.`,
    ];
  }
  if (status === 402) {
    return [
      "Not enough Webmetic credits",
      `This needs ${detail.required ?? "more"} credits, you have ${detail.available ?? "fewer"}. Top up via your credit balance at the top of the ${dashboardLink("", "Webmetic dashboard")}.`,
    ];
  }
  if (status === 409) {
    return [
      "Webmetic is already revealing this contact",
      "Run the node again in a moment, or turn on Retry On Fail in the node settings.",
    ];
  }
  if (status === 429) {
    return [
      "Too many requests to Webmetic",
      "Webmetic allows one request per second. Run it again in a moment, or add a Wait node between Webmetic nodes.",
    ];
  }
  if (status === 502) {
    return [
      "Contact data is temporarily unavailable",
      "Please try again in a few minutes.",
    ];
  }
  return [
    `Webmetic answered with status ${status}`,
    String(detail.message ?? code ?? ""),
  ];
}

// n8n's own text for a 403 is "Forbidden - perhaps check your credentials?",
// which is wrong for most of ours. Every operation requests with
// ignoreHttpStatusErrors and passes its response through here first.
async function explainErrors(
  this: IExecuteSingleFunctions,
  items: INodeExecutionData[],
  response: IN8nHttpFullResponse,
): Promise<INodeExecutionData[]> {
  if (response.statusCode < 400) return items;
  let body = response.body as unknown;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = { message: body };
    }
  }
  const errorBody = (body ?? {}) as JsonObject;
  const raw = errorBody.detail;
  const detail = (raw && typeof raw === "object" ? raw : {}) as JsonObject;
  const code = String(typeof raw === "string" ? raw : (detail.error ?? errorBody.error ?? ""));
  const [message, description] = explain(response.statusCode, code, detail);
  throw new NodeApiError(this.getNode(), errorBody, {
    message,
    description,
    httpCode: String(response.statusCode),
  });
}

// Version 2 outputs one item per company; version 1 (existing workflows)
// keeps the single item holding the `result` array.
// Declarative nodes return items without a link to their input item, and n8n
// can only guess that link when input and output counts match. Without it,
// $('Earlier node').item breaks after Find drops a company nobody fits.
async function pairWithInput(
  this: IExecuteSingleFunctions,
  items: INodeExecutionData[],
): Promise<INodeExecutionData[]> {
  const item = this.getItemIndex();
  return items.map((entry) => ({ ...entry, pairedItem: { item } }));
}

const oneItemPerCompany: INodeRequestOutput = {
  postReceive: [
    explainErrors,
    {
      type: "rootProperty",
      enabled: "={{ $version >= 2 }}",
      properties: { property: "result" },
    },
    pairWithInput,
  ],
};

export class Webmetic implements INodeType {
  description: INodeTypeDescription = {
    displayName: "Webmetic",
    name: "webmetic",
    icon: { light: "file:webmetic.svg", dark: "file:webmetic-dark.svg" },
    group: ["transform"],
    version: [1, 2],
    defaultVersion: 2,
    subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
    description: "Get the companies visiting your website and contact persons at them",
    defaults: {
      name: "Webmetic",
    },
    inputs: [NodeConnectionTypes.Main],
    outputs: [NodeConnectionTypes.Main],
    usableAsTool: true,
    credentials: [
      {
        name: "webmeticApi",
        required: true,
      },
    ],
    requestDefaults: {
      baseURL: "https://hub.webmetic.de",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
    },
    properties: [
      {
        displayName: "Resource",
        name: "resource",
        type: "options",
        noDataExpression: true,
        options: [
          {
            name: "New Visit",
            value: "newVisits",
            description:
              "Get companies that have visited a domain for the first time",
          },
          {
            name: "Intensive Visit",
            value: "intensiveVisits",
            description:
              "Get companies that have had intensive visits to a domain",
          },
          {
            name: "Returning Visit",
            value: "returningVisits",
            description:
              "Get companies that have visited a domain multiple times",
          },
          {
            name: "Contact",
            value: "contact",
            description:
              "Find a contact person at a company that visited your website",
          },
        ],
        default: "newVisits",
      },
      {
        displayName: "Operation",
        name: "operation",
        type: "options",
        noDataExpression: true,
        displayOptions: {
          show: {
            resource: ["newVisits"],
          },
        },
        options: [
          {
            name: "Get",
            value: "get",
            action: "Get new visits",
            description:
              "Get a list of companies that have visited the specified domain for the first time",
            routing: {
              request: {
                method: "GET",
                url: "/new-visits",
                ignoreHttpStatusErrors: true,
              },
              output: oneItemPerCompany,
            },
          },
        ],
        default: "get",
      },
      {
        displayName: "Operation",
        name: "operation",
        type: "options",
        noDataExpression: true,
        displayOptions: {
          show: {
            resource: ["intensiveVisits"],
          },
        },
        options: [
          {
            name: "Get",
            value: "get",
            action: "Get intensive visits",
            description:
              "Get a list of companies that have had intensive visits to the specified domain",
            routing: {
              request: {
                method: "GET",
                url: "/intensive-visits",
                ignoreHttpStatusErrors: true,
              },
              output: oneItemPerCompany,
            },
          },
        ],
        default: "get",
      },
      {
        displayName: "Operation",
        name: "operation",
        type: "options",
        noDataExpression: true,
        displayOptions: {
          show: {
            resource: ["returningVisits"],
          },
        },
        options: [
          {
            name: "Get",
            value: "get",
            action: "Get returning visits",
            description:
              "Get a list of companies that have visited the specified domain multiple times",
            routing: {
              request: {
                method: "GET",
                url: "/returning-visits",
                ignoreHttpStatusErrors: true,
              },
              output: oneItemPerCompany,
            },
          },
        ],
        default: "get",
      },
      {
        displayName: "Operation",
        name: "operation",
        type: "options",
        noDataExpression: true,
        displayOptions: {
          show: {
            resource: ["contact"],
          },
        },
        options: [
          {
            name: "Find",
            value: "find",
            action: "Find a contact person",
            description:
              "Find the first contact person matching your filters and reveal their e-mail or phone number (costs credits)",
            routing: {
              request: {
                method: "POST",
                url: "/contacts/find",
                ignoreHttpStatusErrors: true,
              },
              output: {
                // Nobody fitting: no item, so the branch stops for this company
                postReceive: [
                  explainErrors,
                  {
                    type: "filter",
                    properties: { pass: "={{ $responseItem.found }}" },
                  },
                  pairWithInput,
                ],
              },
            },
          },
        ],
        default: "find",
      },
      {
        displayName:
          'Contacts need a one-time setup in Webmetic: <a href="https://app.webmetic.de/?menu=icp_settings" target="_blank">open the contact setup</a>, choose your target group and confirm. This also unlocks your welcome credits.',
        name: "contactSetupNotice",
        type: "notice",
        default: "",
        displayOptions: {
          show: {
            resource: ["contact"],
            operation: ["find"],
          },
        },
      },
      {
        displayName: "Company ID",
        name: "companyId",
        type: "string",
        required: true,
        displayOptions: {
          show: {
            resource: ["contact"],
            operation: ["find"],
          },
        },
        default: "={{ $json.company_id }}",
        description:
          "The company_id of a company that visited your website, e.g. from a Webmetic visits node. Contacts are only available for identified visitors.",
        routing: {
          send: {
            type: "body",
            property: "company_id",
          },
        },
      },
      {
        displayName: "Reveal",
        name: "reveal",
        type: "options",
        displayOptions: {
          show: {
            resource: ["contact"],
            operation: ["find"],
          },
        },
        options: [
          {
            name: "Email and LinkedIn (2 Credits)",
            value: "email",
          },
          {
            name: "Phone Numbers (8 Credits)",
            value: "phone",
          },
          {
            name: "Email and Phone (10 Credits)",
            value: "both",
          },
        ],
        default: "email",
        description:
          "Which contact data to reveal. Only delivered data is charged, data you revealed before is free.",
        routing: {
          send: {
            type: "body",
            property: "reveal",
          },
        },
      },
      // Same choices as the contact setup in the dashboard (icp/types.ts):
      // department groups, each worth one or more provider departments, and
      // one minimum level for all of them.
      {
        displayName: "Departments",
        name: "departments",
        type: "multiOptions",
        displayOptions: {
          show: {
            resource: ["contact"],
            operation: ["find"],
          },
        },
        options: [
          { name: "Business Development", value: "Business Development" },
          { name: "Finance & Legal", value: "Finance,Legal" },
          { name: "HR", value: "Human Resources" },
          { name: "Management", value: "General Management" },
          { name: "Marketing", value: "Marketing" },
          { name: "Sales", value: "Sales" },
          {
            name: "Tech & Product",
            value: "Engineering & Technical,Information Technology,Product",
          },
        ],
        default: [],
        description:
          "Leave empty to use the departments from your contact setup in the Webmetic dashboard",
        routing: {
          send: {
            type: "body",
            property: "filters.departments",
            value: '={{ $value.length ? $value.flatMap(v => v.split(",")) : undefined }}',
          },
        },
      },
      {
        displayName: "Minimum Level",
        name: "minimumLevel",
        type: "options",
        displayOptions: {
          show: {
            resource: ["contact"],
            operation: ["find"],
          },
        },
        options: [
          { name: "Same as Webmetic Setup", value: 0 },
          { name: "Manager and Above", value: 4 },
          { name: "Division Lead and Above", value: 6 },
          { name: "Executives Only", value: 9 },
        ],
        default: 0,
        routing: {
          send: {
            type: "body",
            property: "filters.seniority",
            value:
              "={{ $value ? [10, 9, 8, 7, 6, 5, 4].filter(level => level >= $value) : undefined }}",
          },
        },
      },
      {
        displayName: "Domain",
        name: "domain",
        type: "string",
        required: true,
        displayOptions: {
          show: {
            resource: ["newVisits", "intensiveVisits", "returningVisits"],
            operation: ["get"],
          },
        },
        default: "",
        placeholder: "example.com",
        description:
          "The main domain as shown under Menu > Websites in your Webmetic dashboard, without https:// and without www. Use the main domain even if the tracking code runs on a subdomain.",
        routing: {
          request: {
            qs: {
              domain: "={{$value}}",
            },
          },
        },
      },
      {
        displayName: "Additional Fields",
        name: "additionalFields",
        type: "collection",
        default: {},
        placeholder: "Add Field",
        displayOptions: {
          show: {
            resource: ["newVisits", "intensiveVisits", "returningVisits"],
            operation: ["get"],
          },
        },
        options: [
          {
            displayName: "From Date",
            name: "from_date",
            type: "string",
            default: "-30 days",
            placeholder: "-30 days",
            description: "Starting date/time or relative date like '-30 days', '-12 hours', '-45 minutes'. Examples: '2023-01-01', '-7 days', '-30 minutes', 'now'.",
            routing: {
              request: {
                qs: {
                  from_date: "={{$value}}",
                },
              },
            },
          },
          {
            displayName: "To Date",
            name: "to_date",
            type: "string",
            default: "now",
            placeholder: "now",
            description: "Ending date/time or 'now' for current date/time. Examples: '2023-01-31', '-15 minutes', 'now'.",
            routing: {
              request: {
                qs: {
                  to_date: "={{$value}}",
                },
              },
            },
          },
        ],
      },
    ],
  };
}
