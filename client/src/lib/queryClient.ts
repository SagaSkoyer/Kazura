import { QueryClient, QueryFunction } from "@tanstack/react-query";

// Global function to transform sentence data to prevent React error #31
export function transformSentenceData(data: any): any {
  if (!data) return data;

  // TOP-LEVEL ARRAY GUARD: Handle direct arrays of sentence objects
  if (Array.isArray(data)) {
    return data.map(item => transformSentenceData(item));
  }

  // Helper function to transform individual sentence objects
  const transformSentence = (sentence: any) => {
    if (!sentence || typeof sentence !== 'object') return sentence;

    const transformed = { ...sentence };

    // Word-level arrays that should be preserved for interactive features
    const wordLevelArrays = [
      'surface_form_start_char',
      'surface_form_end_char',
      'word_translation',
      'base_forms',
      'surface_forms',
      'word_readings',
      'should_underline',
      'is_known',
      'is_blocked',
      'is_learning',
      'is_pre_learned',
      'is_non_word',
      'gender',
      'frequency_community_dictionary'
    ];

    // Convert array fields to strings EXCEPT word-level arrays needed for word boundaries
    Object.keys(transformed).forEach(key => {
      if (Array.isArray(transformed[key]) && !wordLevelArrays.includes(key)) {
        transformed[key] = transformed[key].join(', ');
      }
    });

    return transformed;
  };

  // Handle single document with sentences array (e.g., /api/documents/47)
  if ('sentences' in data && Array.isArray(data.sentences)) {
    return {
      ...data,
      sentences: data.sentences.map(transformSentence)
    };
  }

  // If data has documents with sentences, transform them
  if ('documents' in data && Array.isArray(data.documents)) {
    return {
      ...data,
      documents: data.documents.map((doc: any) => ({
        ...doc,
        sentences: Array.isArray(doc.sentences) ? doc.sentences.map(transformSentence) : doc.sentences
      }))
    };
  }

  // If data is a sentence object (check for sentence-like properties)
  const sentenceFields = ['sentence_display', 'surface_forms', 'base_forms', 'word_translation', 'content_hash', 'sentence_index', 'sentence_translation'];
  const hasSentenceField = sentenceFields.some(field => field in data);

  if (hasSentenceField) {
    return transformSentence(data);
  }

  return data;
}

/** Fired when the API says the session is gone, so AuthContext can drop the
 *  user instead of leaving the app rendering signed-in chrome over dead
 *  queries. Sessions last 90 days, so this is rare — but when it happens it
 *  hits every request at once. */
export const UNAUTHORIZED_EVENT = 'kazura:unauthorized';

export function notifyUnauthorized() {
  window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
}

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    if (res.status === 401) notifyUnauthorized();
    const text = (await res.text()) || res.statusText;
    throw new Error(`${res.status}: ${text}`);
  }
}

export class ParsingPendingError extends Error {
  constructor() {
    super("Sentence parsing in progress");
    this.name = "ParsingPendingError";
  }
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
  // Optional, for callers that can be cancelled mid-flight — the Pre-Learn
  // dialog aborts its run when the user closes it. An aborted fetch rejects
  // with an AbortError, which those callers already recognise.
  signal?: AbortSignal,
): Promise<Response> {
  // Use Python Flask server on port 5001 in development
  const apiUrl = import.meta.env.MODE === 'development' && !url.startsWith('http')
    ? `http://localhost:5001${url}`
    : url;
    
  const res = await fetch(apiUrl, {
    method,
    headers: data ? { "Content-Type": "application/json" } : {},
    body: data ? JSON.stringify(data) : undefined,
    credentials: "include",
    signal,
  });

  await throwIfResNotOk(res);
  return res;
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    const url = queryKey[0] as string;
    // Use Python Flask server on port 5001 in development
    const apiUrl = import.meta.env.MODE === 'development' && !url.startsWith('http')
      ? `http://localhost:5001${url}`
      : url;
      
    const res = await fetch(apiUrl, {
      credentials: "include",
    });

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      notifyUnauthorized();
      return null;
    }

    if (res.status === 202) {
      throw new ParsingPendingError();
    }

    await throwIfResNotOk(res);
    const data = await res.json();
    return transformSentenceData(data);
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});
