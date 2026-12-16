import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { resetAttachmentPreviewsForTesting } from "../../hooks/useAttachmentPreview";
import { Tile, Viewer, type FlatItem } from "./EvidenceViewer";

const get = vi.hoisted(() => vi.fn());
vi.mock("../../api/bridge", () => ({ bridge: { getLocalFilePreview: get } }));
const item: FlatItem = { group: "Check", path: "/a.png", file: "a.png", caption: "", step: "", kind: "image" };
const props = { items: [item], index: 0, onIndex: vi.fn(), onClose: vi.fn() };
afterEach(() => { cleanup(); get.mockReset(); resetAttachmentPreviewsForTesting(); vi.unstubAllGlobals(); });

test("a remote refusal can be retried without restarting", async () => {
  get.mockRejectedValueOnce({ code: "NOT_FOUND", message: "403" }).mockResolvedValueOnce("data:image/png;base64,AQ==");
  render(<Viewer {...props} />);
  fireEvent.click(await screen.findByText("Retry"));
  await screen.findByAltText("a.png");
  expect(get).toHaveBeenCalledTimes(2);
});

test("thumbnail downloads are bounded and opening a different image skips the queue", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const finish: Array<() => void> = [];
  get.mockImplementation(() => new Promise(resolve => finish.push(() => resolve("data:image/png;base64,AQ=="))));
  const gallery = render(<>{[1,2,3,4].map(n => <Tile key={n} item={{...item, path: n+".png"}} onOpen={vi.fn()} />)}</>);
  expect(get).toHaveBeenCalledTimes(2);
  render(<Viewer {...props}/>);
  expect(get).toHaveBeenLastCalledWith("/a.png");
  gallery.unmount();
  await act(async () => { finish.forEach(done => done()); });
  expect(get).toHaveBeenCalledTimes(3);
});

test("recordings use a playable blob and release it when closed", async () => {
  const revoke = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: () => "blob:clip", revokeObjectURL: revoke });
  get.mockResolvedValue("data:video/webm;base64,AQ==");
  const view = render(<Viewer {...props} items={[{...item,path:"/video.webm",kind:"video"}]} />);
  await waitFor(() => expect(view.container.querySelector("video")?.src).toBe("blob:clip"));
  view.unmount();
  expect(revoke).toHaveBeenCalledWith("blob:clip");
});
