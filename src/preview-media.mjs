import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { inspectMedia } from './media.mjs';

const exec = promisify(execFile);
export const IMPORT_MEDIA = `
function run(args) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  try {
    app.activate();
    if (args[0] === 'folder') return JSON.stringify([app.chooseFolder({ withPrompt:'选择背景文件夹，仅浏览这一层' }).toString()]);
    const files = app.chooseFile({ withPrompt:'添加图片或视频，可多选', multipleSelectionsAllowed:true,
      ofType:['public.image','public.movie','org.webmproject.webm','webm'] });
    return JSON.stringify(files.map(file => file.toString()));
  } catch (e) {
    if (e.errorNumber === -128) return '[]';
    throw e;
  }
}`;

export async function importMedia(kind, signal, run = exec) {
  if (!['folder', 'files'].includes(kind)) throw Error('picker');
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', IMPORT_MEDIA, kind],
    { timeout: 120000, maxBuffer: 512 * 1024, signal });
  const paths = JSON.parse(stdout);
  if (!Array.isArray(paths) || paths.length > (kind === 'folder' ? 1 : 200)) throw Error('picker');
  return paths;
}

// The renderer gets a newly drawn, bounded JPEG, never a file handle to
// unselected library items. No thumbnails are persisted.
export const PREVIEW_MEDIA = `
ObjC.import("AppKit");
function run() {
  const raw = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const args = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(raw, $.NSUTF8StringEncoding)));
  const url = $.NSURL.fileURLWithPath($(args[0]));
  let image;
  if (args[1] === "video") {
    ObjC.import("AVFoundation");
    ObjC.import("CoreMedia");
    const asset = $.NSClassFromString("AVURLAsset").alloc.initWithURLOptions(url, $({}));
    const gen = $.NSClassFromString("AVAssetImageGenerator").alloc.initWithAsset(asset);
    gen.appliesPreferredTrackTransform = true;
    gen.maximumSize = $.NSMakeSize(384, 384);
    const frame = gen.copyCGImageAtTimeActualTimeError($.CMTimeMakeWithSeconds(0, 600), null, null);
    image = $.NSImage.alloc.initWithCGImageSize(frame, $.NSMakeSize(0, 0));
  } else image = $.NSImage.alloc.initWithContentsOfURL(url);
  const size = image.size;
  const scale = Math.max(224 / size.width, 128 / size.height);
  if (!(scale > 0 && isFinite(scale))) throw Error('empty');
  const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
    null, 224, 128, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0);
  $.NSGraphicsContext.saveGraphicsState;
  $.NSGraphicsContext.setCurrentContext($.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap));
  const w = size.width * scale, h = size.height * scale;
  image.drawInRectFromRectOperationFraction($.NSMakeRect((224-w)/2,(128-h)/2,w,h), $.NSMakeRect(0,0,size.width,size.height), 2, 1);
  $.NSGraphicsContext.restoreGraphicsState;
  return ObjC.unwrap(bitmap.representationUsingTypeProperties(3, $({NSImageCompressionFactor:0.76})).base64EncodedStringWithOptions(0));
}`;

export async function thumbnail(file, signal, run = exec) {
  if (file.kind === 'image' && file.size > 64 * 1024 * 1024) return null;
  if (inspectMedia(file.path, file) !== file) return null;
  const task = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', PREVIEW_MEDIA],
    { timeout: 4300, maxBuffer: 98304, signal });
  // Keep the path out of process listings, including while a decoder stalls.
  task.child.stdin.on('error', () => {});
  task.child.stdin.end(JSON.stringify([file.path, file.kind]));
  const { stdout } = await task;
  const jpeg = stdout.trim();
  if (!/^\/9j\/[A-Za-z0-9+/]+=*$/.test(jpeg) || jpeg.length > 98304 || inspectMedia(file.path, file) !== file) return null;
  return jpeg;
}
