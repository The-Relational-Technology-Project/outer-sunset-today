import { useRef, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { supabase } from "@/integrations/supabase/client";
import { CheckCircle, ImagePlus, Sparkles, Trash2, X } from "lucide-react";

// One door for events found in the wild: paste a WhatsApp message, drop in a
// flyer photo, or give a link. The reader returns what it found; nothing is
// published until the steward has looked at it here.

const EVENT_TYPES = ["community", "food", "music", "wellness", "outdoor", "art", "family", "market", "volunteer"];

interface Draft {
  key: string;
  title: string;
  location: string;
  event_date: string;
  start_time: string;
  end_time: string;
  description: string;
  event_type: string;
  source_url: string;
  already_listed: { id: string; title: string; status: string } | null;
  needs: string[];
  published?: "added" | "already";
}

const password = () => sessionStorage.getItem("admin_password") || "";

// supabase.functions.invoke hides the function's own error text behind a
// generic message; dig it out so the steward sees what actually went wrong.
async function errorText(error: unknown): Promise<string> {
  const context = (error as { context?: Response })?.context;
  if (context && typeof context.json === "function") {
    try {
      const body = await context.json();
      if (body?.error) return String(body.error);
    } catch {
      /* fall through to the generic message */
    }
  }
  return error instanceof Error ? error.message : "Something went wrong";
}

// Phone photos are several megabytes; a flyer reads fine at 1600px.
async function shrinkImage(file: File): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Couldn't read that image"));
    reader.readAsDataURL(file);
  });
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode"));
      el.src = dataUrl;
    });
    const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext("2d")?.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.85);
  } catch {
    // A format the browser can't draw (some HEIC files): send it as it is.
    return dataUrl;
  }
}

const isReady = (d: Draft) =>
  d.title.trim().length > 2 && d.location.trim() && /^\d{4}-\d{2}-\d{2}$/.test(d.event_date) && /^\d{2}:\d{2}/.test(d.start_time);

export function QuickAdd({ onPublished }: { onPublished?: () => void }) {
  const [text, setText] = useState("");
  const [image, setImage] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [isReading, setIsReading] = useState(false);
  const [isPublishing, setIsPublishing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const { toast } = useToast();

  const attach = async (file: File | undefined | null) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast({ title: "That isn't an image", description: "Attach a photo or screenshot of the flyer.", variant: "destructive" });
      return;
    }
    try {
      setImage(await shrinkImage(file));
    } catch (error) {
      toast({ title: "Couldn't use that image", description: await errorText(error), variant: "destructive" });
    }
  };

  const read = async () => {
    const trimmed = text.trim();
    if (!trimmed && !image) return;
    setIsReading(true);
    setNote(null);
    try {
      // A lone link is fetched and read; a link inside a longer message is just part of the text.
      const loneLink = /^https?:\/\/\S+$/.test(trimmed) ? trimmed : "";
      const { data, error } = await supabase.functions.invoke("quick-add-event", {
        body: {
          password: password(),
          text: loneLink ? "" : trimmed,
          url: loneLink || undefined,
          image: image || undefined,
        },
      });
      if (error) throw error;
      const found: Draft[] = (data?.events || []).map((e: Omit<Draft, "key">, i: number) => ({ ...e, key: `${Date.now()}-${i}` }));
      setDrafts(found);
      if (found.length === 0) {
        setNote("No events found in that. If there is one, add the missing details (date, time, place) to the text and try again.");
      }
    } catch (error) {
      toast({ title: "Couldn't read that", description: await errorText(error), variant: "destructive" });
    } finally {
      setIsReading(false);
    }
  };

  const update = (key: string, patch: Partial<Draft>) =>
    setDrafts((prev) => prev.map((d) => (d.key === key ? { ...d, ...patch } : d)));

  const publish = async (targets: Draft[]) => {
    const ready = targets.filter((d) => !d.published && isReady(d));
    if (ready.length === 0) return;
    setIsPublishing(true);
    try {
      const { data, error } = await supabase.functions.invoke("add-events", {
        body: {
          password: password(),
          events: ready.map((d) => ({
            title: d.title.trim(),
            location: d.location.trim(),
            event_date: d.event_date,
            start_time: d.start_time.slice(0, 5),
            end_time: d.end_time ? d.end_time.slice(0, 5) : undefined,
            description: d.description.trim() || undefined,
            event_type: d.event_type,
            source_url: d.source_url || undefined,
          })),
        },
      });
      if (error) throw error;
      const details: { status: string; reason?: string }[] = data?.details || [];
      const failures: string[] = [];
      setDrafts((prev) =>
        prev.map((d) => {
          const i = ready.findIndex((r) => r.key === d.key);
          if (i === -1) return d;
          const result = details[i];
          if (result?.status === "inserted") return { ...d, published: "added" as const };
          if (result?.status === "skipped") return { ...d, published: "already" as const };
          failures.push(`${d.title}: ${result?.reason || "not saved"}`);
          return d;
        }),
      );
      if (failures.length) {
        toast({ title: "Some events weren't saved", description: failures.join("; "), variant: "destructive" });
      } else {
        toast({
          title: data?.inserted ? `${data.inserted} event${data.inserted === 1 ? "" : "s"} on the calendar` : "Already on the calendar",
          description: data?.skipped ? `${data.skipped} matched an existing listing and weren't added twice.` : undefined,
        });
        setText("");
        setImage(null);
      }
      onPublished?.();
    } catch (error) {
      toast({ title: "Publish failed", description: await errorText(error), variant: "destructive" });
    } finally {
      setIsPublishing(false);
    }
  };

  const unpublished = drafts.filter((d) => !d.published);
  const readyCount = unpublished.filter(isReady).length;

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Sparkles className="w-5 h-5 text-primary" />
          Quick add
        </CardTitle>
        <CardDescription>
          Paste a message from a neighborhood group, a link, or a flyer photo. You check the details, then it goes on the calendar.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const file = Array.from(e.clipboardData.files).find((f) => f.type.startsWith("image/"));
            if (file) {
              e.preventDefault();
              attach(file);
            }
          }}
          placeholder="Paste the message or link here. You can also paste a screenshot."
          rows={4}
        />

        {image && (
          <div className="relative inline-block">
            <img src={image} alt="Attached flyer" className="max-h-40 rounded border" />
            <Button
              type="button"
              size="icon"
              variant="secondary"
              className="absolute -top-2 -right-2 h-7 w-7 rounded-full"
              onClick={() => setImage(null)}
              aria-label="Remove image"
            >
              <X className="w-4 h-4" />
            </Button>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              attach(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          <Button type="button" variant="outline" onClick={() => fileInput.current?.click()}>
            <ImagePlus className="w-4 h-4 mr-2" />
            {image ? "Change photo" : "Add flyer photo"}
          </Button>
          <Button type="button" onClick={read} disabled={isReading || (!text.trim() && !image)}>
            {isReading ? "Reading..." : "Read events"}
          </Button>
        </div>

        {note && <p className="text-sm text-muted-foreground">{note}</p>}

        {drafts.length > 0 && (
          <div className="space-y-4 pt-2">
            {drafts.map((d) => (
              <div key={d.key} className="rounded-lg border p-4 space-y-3 bg-background">
                {d.published ? (
                  <div className="flex items-center gap-2 text-sm">
                    <CheckCircle className="w-4 h-4 text-green-600" />
                    <span className="font-medium">{d.title}</span>
                    <span className="text-muted-foreground">
                      {d.published === "added" ? "is on the calendar" : "was already on the calendar"}
                    </span>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap gap-2">
                      {d.already_listed && (
                        <Badge variant="secondary">
                          Already listed as "{d.already_listed.title}"
                          {d.already_listed.status !== "approved" ? ` (${d.already_listed.status})` : ""}
                        </Badge>
                      )}
                      {d.needs.map((n) => (
                        <Badge key={n} variant="destructive">
                          Check: {n}
                        </Badge>
                      ))}
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`title-${d.key}`}>Title</Label>
                      <Input id={`title-${d.key}`} value={d.title} onChange={(e) => update(d.key, { title: e.target.value })} />
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div className="space-y-1">
                        <Label htmlFor={`date-${d.key}`}>Date</Label>
                        <Input id={`date-${d.key}`} type="date" value={d.event_date} onChange={(e) => update(d.key, { event_date: e.target.value })} />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`start-${d.key}`}>Starts</Label>
                        <Input id={`start-${d.key}`} type="time" value={d.start_time} onChange={(e) => update(d.key, { start_time: e.target.value })} />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`end-${d.key}`}>Ends (optional)</Label>
                        <Input id={`end-${d.key}`} type="time" value={d.end_time} onChange={(e) => update(d.key, { end_time: e.target.value })} />
                      </div>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor={`location-${d.key}`}>Where</Label>
                        <Input id={`location-${d.key}`} value={d.location} onChange={(e) => update(d.key, { location: e.target.value })} placeholder="Venue and street address" />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`type-${d.key}`}>Type</Label>
                        <select
                          id={`type-${d.key}`}
                          value={d.event_type}
                          onChange={(e) => update(d.key, { event_type: e.target.value })}
                          className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        >
                          {EVENT_TYPES.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`description-${d.key}`}>Description</Label>
                      <Textarea id={`description-${d.key}`} rows={2} value={d.description} onChange={(e) => update(d.key, { description: e.target.value })} />
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" size="sm" onClick={() => publish([d])} disabled={isPublishing || !isReady(d)}>
                        {d.already_listed ? "Add missing details to the listing" : "Publish"}
                      </Button>
                      <Button type="button" size="sm" variant="ghost" onClick={() => setDrafts((prev) => prev.filter((x) => x.key !== d.key))}>
                        <Trash2 className="w-4 h-4 mr-2" />
                        Discard
                      </Button>
                      {!isReady(d) && <span className="text-sm text-muted-foreground self-center">Needs a title, date, start time and place.</span>}
                    </div>
                  </>
                )}
              </div>
            ))}

            {unpublished.length > 1 && (
              <Button type="button" onClick={() => publish(unpublished)} disabled={isPublishing || readyCount === 0}>
                {isPublishing ? "Publishing..." : `Publish all ${readyCount} ready`}
              </Button>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
