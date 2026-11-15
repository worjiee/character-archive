import { importJson } from "../../../../src/lib/importers/presentation";
import { getAuthenticatedUserApiSession, requireUserApiSession } from "@/src/lib/auth";
import {
  getImportMethod,
  getSourceJson,
  getSourceUrl,
  importErrorResponse,
  readJson,
  ImportRequestError,
} from "../errors";

export async function POST(request: Request): Promise<Response> {
  const unauthorized = await requireUserApiSession(request);
  if (unauthorized) {
    if (unauthorized.status === 401) {
      return Response.json({ error: { code: "AUTHENTICATION_REQUIRED", message: "Your session has expired. Sign in again and retry." } }, { status: 401 });
    }
    return unauthorized;
  }
  let detectedProvider: string | null = null;
  let resolvedSupportState: string | null = null;
  try {
    const body = await readJson(request);
    const method = getImportMethod(body);
    const session = await getAuthenticatedUserApiSession(request);
    if (!session) return Response.json({ error: { code: "AUTHENTICATION_REQUIRED", message: "Your session has expired. Sign in again and retry." } }, { status: 401 });
    if (method === "browser-bridge") {
      throw new ImportRequestError("INVALID_IMPORT_METHOD", "Bridge previews are loaded from their bridge job.");
    }
    const sourceUrl = getSourceUrl(body);
    const { createImportPreviewJob } = await import("../../../../src/lib/importers/preview-jobs");
    if (method === "manual-json") {
      const { normalizeManualJanitorCharacter } = await import("../../../../src/lib/importers/janitor");
      return await importJson(await createImportPreviewJob(
        session.sessionId,
        normalizeManualJanitorCharacter(sourceUrl, getSourceJson(body)),
        "manual-json",
      ), session.principal);
    }
    const { defaultSourceOrchestrator } = await import("../../../../src/lib/importers/retrieval");
    const support = defaultSourceOrchestrator.supportState(sourceUrl);
    detectedProvider = support.detectedProvider ?? null;
    resolvedSupportState = support.state;
    if (support.state !== "AVAILABLE") {
      const pendingDataCat = support.state === "RECOGNIZED_PENDING_CAPABILITY";
      return Response.json({
        detectedProvider: support.detectedProvider,
        supportState: support.state,
        error: {
          code: pendingDataCat ? "SOURCE_PENDING_CAPABILITY" : support.state === "RECOGNIZED_UNAVAILABLE" ? "SOURCE_UNAVAILABLE" : "UNSUPPORTED_SOURCE",
          message: pendingDataCat
            ? "DataCat importing is not available yet. You can upload the Character Card instead."
            : "This source isn't supported yet. You can upload the Character Card instead.",
        },
      }, { status: 422 });
    }
    const candidate = await defaultSourceOrchestrator.retrieveSingleCandidate(sourceUrl, {
      mode: "PUBLIC_ONLY",
    });
    const job = await createImportPreviewJob(
      session.sessionId,
      candidate,
      "automatic-url",
    );
    return await importJson({
      ...job,
      detectedProvider: support.detectedProvider,
      supportState: support.state,
    }, session.principal);
  } catch (error) {
    const response = importErrorResponse(error);
    if (!resolvedSupportState) return response;
    const body = await response.json() as Record<string, unknown>;
    return Response.json({ ...body, detectedProvider, supportState: resolvedSupportState }, { status: response.status });
  }
}
