import fs from "fs";

export type OmittableString =
  | string
  | {
      data: string;
      omittedLength: number;
    };

export async function readFileOmitted(
  filePath: string,
  lengthLimit: number,
  regularFileOnly = false
): Promise<OmittableString> {
  let file: fs.promises.FileHandle;
  try {
    try {
      if (regularFileOnly && !(await fs.promises.lstat(filePath)).isFile()) return "";
      // eslint-disable-next-line no-bitwise
      const flags = regularFileOnly ? fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK : "r";
      file = await fs.promises.open(filePath, flags);
    } catch (e) {
      if (e.code === "ENOENT" || (regularFileOnly && e.code === "ELOOP")) return "";
      throw e;
    }

    const stat = await file.stat();
    if (regularFileOnly && !stat.isFile()) return "";
    const fullLength = stat.size;
    const buffer = Buffer.allocUnsafe(Math.min(fullLength, lengthLimit));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const data = buffer.toString("utf8");
    if (bytesRead < fullLength)
      return {
        data,
        omittedLength: fullLength - bytesRead
      };
    else return data;
  } finally {
    if (file) await file.close();
  }
}

export function bufferToOmitted(buffer: Buffer, lengthLimit: number): OmittableString {
  const data = buffer.subarray(0, lengthLimit).toString("utf8");
  return buffer.length > lengthLimit ? { data, omittedLength: buffer.length - lengthLimit } : data;
}

export function stringToOmited(str: string, lengthLimit: number): OmittableString {
  if (str.length <= lengthLimit) return str;

  const omitted = str.length - lengthLimit;
  return {
    data: str.substr(0, lengthLimit),
    omittedLength: omitted
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isOmittableString(object: any): object is OmittableString {
  return (
    typeof object === "string" ||
    ("data" in object &&
      typeof object.data === "string" &&
      "omittedLength" in object &&
      typeof object.omittedLength === "number")
  );
}

export function omittableStringToString(omittableString: OmittableString) {
  return typeof omittableString === "string" ? omittableString : omittableString.data;
}

export function prependOmittableString(str: string, omittableString: OmittableString, trim = false): OmittableString {
  // eslint-disable-next-line @typescript-eslint/no-shadow
  const trimString = (str: string) => (trim ? str.trim() : str);
  return typeof omittableString === "string"
    ? trimString(str + omittableString)
    : {
        data: trimString(str + omittableString.data),
        omittedLength: omittableString.omittedLength
      };
}
