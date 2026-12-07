import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formatDateTimeSeconds } from "@/shared/format";

import { ClientRelativeTime } from "../../app/_components/client-relative-time";

const zhMessages = JSON.parse(readFileSync("messages/zh-CN.json", "utf8"));

describe("ClientRelativeTime (F003)", () => {
  it("renders initialText cleanly on SSR and attaches second-precision tooltip title", () => {
    const iso = "2026-12-07T07:45:53.000Z";
    const html = renderToStaticMarkup(
      React.createElement(NextIntlClientProvider, {
        locale: "zh-CN",
        timeZone: "Asia/Shanghai",
        messages: zhMessages,
        children: React.createElement(ClientRelativeTime, {
          iso,
          initialText: "17 分钟前",
          tz: "Asia/Shanghai",
          className: "text-gray-500"
        })
      })
    );

    expect(html).toContain("17 分钟前");
    expect(html).toContain(`title="${formatDateTimeSeconds(iso, "Asia/Shanghai")}"`);
    expect(html).toContain("15:45:53");
  });

  it("reuses subscribeSharedStatusClock from ClientStatusBadge instead of creating extra timers", () => {
    const src = readFileSync("app/_components/client-relative-time.tsx", "utf8");
    expect(src).toContain("subscribeSharedStatusClock");
    expect(src).not.toContain("setInterval");
  });
});
