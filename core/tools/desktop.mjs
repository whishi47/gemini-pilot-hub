// Gemini Pilot Hub - 模块化 MCP 运行时。
// SPDX-License-Identifier: AGPL-3.0-only
import { getAppContext } from "../server/app-context.mjs";
import { defineTool, replyError, replyJson, replyText, resolveBridgePaths } from "./toolkit.mjs";

/** 注册桌面操作工具，组合动作在交付驱动前完成路径校验。 */
export function registerDesktopTools(server) {
  const ctx = getAppContext();
  const {
    fs, path, z, invokeDesktopBridge, analyzeImageWithModel, ROOT_DIR, TMP_CAPTURES_DIR, runCapturedCommand, captureWindowShot, clickWithRetry, recordAudit, resolveAllowedPath
  } = ctx;
  const config = ctx.configProxy;
  const updateState = ctx.updateStateProxy;
  defineTool(server, {
    name: "desktop_list_windows",
    description: "列出当前可见的桌面窗口。",
    inputSchema:
      {
        app: z.string().optional().describe("应用名称"),
        pid: z.number().int().optional().describe("进程标识"),
        on_screen_only: z.boolean().optional().default(true).describe("仅屏幕内窗口")
      },
    run: async ({ app, pid, on_screen_only }) => {
        recordAudit("desktop_list_windows", { app, pid, on_screen_only });
        return await invokeDesktopBridge("list_windows", { app, pid, on_screen_only });
      }
  });

  defineTool(server, {
    name: "desktop_get_window_state",
    description: "读取窗口的辅助功能树与截图。",
    inputSchema:
      {
        pid: z.number().int().describe("进程标识"),
        window_id: z.number().int().describe("窗口标识"),
        include_screenshot: z.boolean().optional().default(false).describe("包含截图"),
        include_accessibility_tree: z.boolean().optional().default(true).describe("包含辅助功能树"),
        query: z.string().optional().describe("查询内容"),
        max_elements: z.number().int().min(1).max(1000).optional().default(150).describe("最大元素数"),
        max_image_dimension: z.number().int().min(0).max(2560).optional().default(1280).describe("截图最大边长"),
        since: z.string().optional().describe("起始引用")
      },
    run: async (args) => {
        recordAudit("desktop_get_window_state", { pid: args.pid, window_id: args.window_id, include_screenshot: args.include_screenshot, query: args.query });
        return await invokeDesktopBridge("get_window_state", args);
      }
  });

  defineTool(server, {
    name: "desktop_get_desktop_state",
    description: "获取整屏截图与桌面状态。",
    inputSchema:
      {
        max_image_dimension: z.number().int().min(0).max(2560).optional().default(1280).describe("截图最大边长")
      },
    run: async ({ max_image_dimension }) => {
        recordAudit("desktop_get_desktop_state", { max_image_dimension });
        return await invokeDesktopBridge("get_desktop_state", { max_image_dimension });
      }
  });

  defineTool(server, {
    name: "desktop_bring_to_front",
    description: "将指定窗口切换到前台。",
    inputSchema:
      {
        pid: z.number().int().describe("进程标识"),
        window_id: z.number().int().optional().describe("窗口标识")
      },
    run: async ({ pid, window_id }) => {
        recordAudit("desktop_bring_to_front", { pid, window_id });
        return await invokeDesktopBridge("bring_to_front", { pid, window_id });
      }
  });

  defineTool(server, {
    name: "desktop_click",
    description: "点击界面元素或指定坐标。",
    inputSchema:
      {
        element_token: z.string().optional().describe("界面元素标识"),
        pid: z.number().int().optional().describe("进程标识"),
        window_id: z.number().int().optional().describe("窗口标识"),
        x: z.number().optional().describe("横坐标"),
        y: z.number().optional().describe("纵坐标"),
        scope: z.enum(["window", "desktop"]).optional().describe("坐标范围"),
        button: z.enum(["left", "right", "middle"]).optional().default("left"),
        count: z.number().int().min(1).max(3).optional().default(1).describe("数量"),
        delivery_mode: z.enum(["background", "foreground"]).optional().describe("投递方式")
      },
    run: async (args) => {
        recordAudit("desktop_click", args);
        return await invokeDesktopBridge("click", args);
      }
  });

  defineTool(server, {
    name: "desktop_type_text",
    description: "向界面元素或聚焦窗口输入文本。",
    inputSchema:
      {
        text: z.string().describe("文本内容"),
        element_token: z.string().optional().describe("界面元素标识"),
        pid: z.number().int().optional().describe("进程标识"),
        window_id: z.number().int().optional().describe("窗口标识"),
        x: z.number().optional().describe("横坐标"),
        y: z.number().optional().describe("纵坐标"),
        scope: z.enum(["window", "desktop"]).optional().describe("坐标范围"),
        delivery_mode: z.enum(["background", "foreground"]).optional(),
        literal: z.boolean().optional().describe("按字面匹配")
      },
    run: async (args) => {
        recordAudit("desktop_type_text", { ...args, text: args.text.slice(0, 100) });
        return await invokeDesktopBridge("type_text", args);
      }
  });

  defineTool(server, {
    name: "desktop_hotkey",
    description: "发送单个按键或组合快捷键。",
    inputSchema:
      {
        keys: z.array(z.string()).min(1).describe("按键列表"),
        pid: z.number().int().optional().describe("进程标识"),
        window_id: z.number().int().optional().describe("窗口标识"),
        element_token: z.string().optional().describe("界面元素标识"),
        scope: z.enum(["window", "desktop"]).optional().describe("坐标范围"),
        delivery_mode: z.enum(["background", "foreground"]).optional()
      },
    run: async ({ keys, ...rest }) => {
        recordAudit("desktop_hotkey", { keys, ...rest });
        if (keys.length === 1) {
          return await invokeDesktopBridge("press_key", { key: keys[0], ...rest });
        }
        return await invokeDesktopBridge("hotkey", { keys, ...rest });
      }
  });

  defineTool(server, {
    name: "desktop_scroll",
    description: "滚动窗口或桌面。",
    inputSchema:
      {
        direction: z.enum(["up", "down", "left", "right"]),
        amount: z.number().int().min(1).max(50).optional().default(3),
        by: z.enum(["line", "page"]).optional().default("line"),
        pid: z.number().int().optional(),
        window_id: z.number().int().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        scope: z.enum(["window", "desktop"]).optional(),
        delivery_mode: z.enum(["background", "foreground"]).optional()
      },
    run: async (args) => {
        recordAudit("desktop_scroll", args);
        return await invokeDesktopBridge("scroll", args);
      }
  });

  defineTool(server, {
    name: "desktop_clipboard",
    description: "读取或写入系统剪贴板。",
    inputSchema:
      {
        action: z.enum(["read", "write"]).describe("操作类型"),
        include_text: z.boolean().optional().default(true).describe("包含文本"),
        text: z.string().optional().describe("文本内容"),
        image_path: z.string().optional().describe("图片路径"),
        file_path: z.string().optional().describe("文件路径")
      },
    run: async ({ action, include_text, text, image_path, file_path }) => {
        recordAudit("desktop_clipboard", { action, include_text, len: text?.length || 0, hasImage: Boolean(image_path), hasFile: Boolean(file_path) });
        if (action === "read") {
          return await invokeDesktopBridge("clipboard_read", { include_text: include_text !== false });
        }
        const provided = [
          typeof text === "string" ? "text" : null,
          image_path ? "image_path" : null,
          file_path ? "file_path" : null
        ].filter(Boolean);
        if (provided.length === 0) {
          return replyError("desktop_clipboard", "Provide one of text, image_path, or file_path when action='write'");
        }
        if (provided.length > 1) {
          return replyError("desktop_clipboard", `Provide exactly one of text, image_path, or file_path (received: ${provided.join(", ")})`);
        }
        if (typeof text === "string") {
          return await invokeDesktopBridge("clipboard_write", { text });
        }
        if (image_path) {
          const resolved = resolveAllowedPath(image_path);
          if (!fs.existsSync(resolved)) {
            return replyError("desktop_clipboard", `image_path 不存在: ${resolved}`);
          }
          return await invokeDesktopBridge("clipboard_write", { image_path: resolved });
        }
        const resolved = resolveAllowedPath(file_path);
        if (!fs.existsSync(resolved)) {
          return replyError("desktop_clipboard", `file_path 不存在: ${resolved}`);
        }
        return await invokeDesktopBridge("clipboard_write", { file_path: resolved });
      }
  });

  defineTool(server, {
    name: "desktop_run_steps",
    description: "一次请求批量执行桌面操作步骤。",
    inputSchema:
      {
        steps: z.array(z.record(z.any())).min(1).max(32).describe("操作步骤"),
        app: z.string().optional().describe("应用名称"),
        window: z.string().optional().describe("窗口标识"),
        pid: z.number().int().optional().describe("进程标识"),
        window_id: z.number().int().optional().describe("窗口标识"),
        delay_ms: z.number().int().min(0).max(2000).optional().default(0),
        delivery_mode: z.enum(["background", "foreground"]).optional(),
        foreground_fallback: z.boolean().optional().default(true).describe("前台回退"),
        observe: z.record(z.any()).optional().describe("仅观察模式")
      },
    run: async (args) => {
        recordAudit("desktop_run_steps", { stepCount: args.steps.length, app: args.app, pid: args.pid });
        return await invokeDesktopBridge("run_steps", resolveBridgePaths(args, resolveAllowedPath), 90000);
      }
  });

  defineTool(server, {
    name: "desktop_drag",
    description: "执行拖拽手势。",
    inputSchema:
      {
        from_x: z.number().describe("起点横坐标"),
        from_y: z.number().describe("起点纵坐标"),
        to_x: z.number().describe("终点横坐标"),
        to_y: z.number().describe("终点纵坐标"),
        pid: z.number().int().optional().describe("进程标识"),
        window_id: z.number().int().optional().describe("窗口标识"),
        scope: z.enum(["window", "desktop"]).optional().describe("坐标范围"),
        button: z.enum(["left", "right", "middle"]).optional().default("left"),
        duration_ms: z.number().int().min(0).max(10000).optional().default(500).describe("持续毫秒数"),
        steps: z.number().int().min(1).max(200).optional().default(20).describe("操作步骤"),
        delivery_mode: z.enum(["background", "foreground"]).optional().describe("投递方式")
      },
    run: async (args) => {
        recordAudit("desktop_drag", args);
        return await invokeDesktopBridge("drag", args);
      }
  });

  defineTool(server, {
    name: "desktop_ocr_find",
    description: "使用本地 OCR 按文字定位屏幕坐标。",
    inputSchema:
      {
        query: z.string().optional().default("").describe("查询内容"),
        pid: z.number().int().optional().describe("进程标识"),
        window_id: z.number().int().optional().describe("窗口标识"),
        click: z.boolean().optional().default(false).describe("是否点击"),
        matchIndex: z.number().int().min(0).optional().default(0).describe("匹配序号"),
        delivery_mode: z.enum(["background", "foreground"]).optional().describe("投递方式")
      },
    run: async ({ query, pid, window_id, click, matchIndex, delivery_mode }) => {
        recordAudit("desktop_ocr_find", { query, pid, window_id, click, matchIndex });
        let tmpPng = null;
        try {
          tmpPng = await captureWindowShot({ pid, window_id });
          const scriptPath = path.join(ROOT_DIR, "win32-ocr.ps1");
          const { stdout } = await runCapturedCommand(
            "powershell.exe",
            ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-ImagePath", tmpPng, "-Query", query || ""],
            { timeout: 20000 }
          );
          const parsed = JSON.parse(stdout.trim());
          let clicked = null;
          if (click && Array.isArray(parsed.matches) && parsed.matches[matchIndex]) {
            const m = parsed.matches[matchIndex];
            const clickRes = await clickWithRetry({ pid, window_id, x: m.cx, y: m.cy, delivery_mode });
            clicked = {
              target: m,
              isError: Boolean(clickRes.isError),
              result: clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "ok"
            };
          }
          return replyJson({ ...parsed, clicked });
        } catch (err) {
          return {
            content: [{ type: "text", text: `[desktop_ocr_find error] ${err?.message || err}` }],
            isError: true
          };
        } finally {
          if (tmpPng) fs.rmSync(tmpPng, { force: true });
        }
      }
  });

  defineTool(server, {
    name: "desktop_find_image",
    description: "使用本地模板匹配定位图片位置。",
    inputSchema:
      {
        templatePath: z.string().describe("模板图片路径"),
        pid: z.number().int().optional().describe("进程标识"),
        window_id: z.number().int().optional().describe("窗口标识"),
        threshold: z.number().min(0.1).max(1.0).optional().default(0.8).describe("匹配阈值"),
        scales: z.string().optional().default("1.0").describe("缩放比例"),
        click: z.boolean().optional().default(false).describe("是否点击"),
        delivery_mode: z.enum(["background", "foreground"]).optional()
      },
    run: async ({ templatePath, pid, window_id, threshold, scales, click, delivery_mode }) => {
        const resolvedTemplate = resolveAllowedPath(templatePath);
        recordAudit("desktop_find_image", { templatePath: resolvedTemplate, pid, window_id, threshold, scales, click });
        if (!fs.existsSync(resolvedTemplate)) {
          return replyError("desktop_find_image", `Template image 不存在: ${resolvedTemplate}`);
        }
        let tmpPng = null;
        try {
          tmpPng = await captureWindowShot({ pid, window_id });
          const scriptPath = path.join(ROOT_DIR, "win32-match.ps1");
          const { stdout } = await runCapturedCommand(
            "powershell.exe",
            [
              "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath,
              "-CapturePath", tmpPng, "-PatternPath", resolvedTemplate,
              "-ScoreFloor", String(threshold), "-ScaleList", scales
            ],
            { timeout: 25000 }
          );
          const parsed = JSON.parse(stdout.trim());
          let clicked = null;
          if (click && parsed.found) {
            const clickRes = await clickWithRetry({ pid, window_id, x: parsed.cx, y: parsed.cy, delivery_mode });
            clicked = {
              x: parsed.cx,
              y: parsed.cy,
              isError: Boolean(clickRes.isError),
              result: clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "ok"
            };
          }
          return replyJson({ ...parsed, clicked });
        } catch (err) {
          return {
            content: [{ type: "text", text: `[desktop_find_image error] ${err?.message || err}` }],
            isError: true
          };
        } finally {
          if (tmpPng) fs.rmSync(tmpPng, { force: true });
        }
      }
  });

  defineTool(server, {
    name: "desktop_window_control",
    description: "控制窗口状态与视觉元素。",
    inputSchema:
      {
        action: z.enum([
          "set_window_frame",
          "launch_app",
          "kill_app",
          "list_apps",
          "invoke_menu",
          "set_value",
          "move_cursor",
          "get_cursor_position",
          "get_screen_size",
          "zoom",
          "page",
          "get_accessibility_tree",
          "health_report",
          "verify_state",
          "check_permissions",
          "parse_visual_regions",
          "start_recording",
          "stop_recording",
          "get_recording_state",
          "replay_trajectory",
          "run_script"
        ]),
        args: z.record(z.any()).optional().default({}).describe("附加参数")
      },
    run: async ({ action, args }) => {
        recordAudit("desktop_window_control", { action });
        return await invokeDesktopBridge(action, resolveBridgePaths(args, resolveAllowedPath), 60000);
      }
  });

  defineTool(server, {
    name: "vision_inspect",
    description: "调用视觉模型识别本地图片或屏幕截图。",
    inputSchema:
      {
        prompt: z.string().describe("任务指令"),
        imagePath: z.string().optional().describe("图片路径"),
        pid: z.number().int().optional().describe("进程标识"),
        window_id: z.number().int().optional().describe("窗口标识"),
        model: z.string().optional().default("gemini-3.5-flash-lite"),
        maxDimension: z.number().int().min(256).max(2048).optional().default(1280),
        crop: z.object({
          x: z.number().min(0),
          y: z.number().min(0),
          width: z.number().min(1),
          height: z.number().min(1)
        }).optional().describe("可选的像素裁剪区域，返回坐标会自动换算"),
        click: z.boolean().optional().default(false).describe("If true (live capture only) and the answer contains {\"x\":0..1000,\"y\":0..1000}, convert to real pixelCoords and click immediately"),
        delivery_mode: z.enum(["background", "foreground"]).optional()
      },
    run: async ({ prompt, imagePath, pid, window_id, model, maxDimension, crop, click, delivery_mode }) => {
        recordAudit("vision_inspect", { imagePath, pid, window_id, model, crop, click, prompt: prompt.slice(0, 120) });
        let tmpPng = null;
        try {
          const targetImg = imagePath ? resolveAllowedPath(imagePath) : (tmpPng = await captureWindowShot({ pid, window_id }));
          const res = await analyzeImageWithModel({
            imagePath: targetImg,
            prompt,
            tmpDir: TMP_CAPTURES_DIR,
            model,
            maxDimension,
            crop: crop || null,
            apiKey: config.visionGeminiApiKey || process.env.VISION_GEMINI_API_KEY || config.geminiApiKey || process.env.GEMINI_API_KEY,
            fallbackUrl: config.visionFallbackUrl || "",
            fallbackModels: config.visionFallbackModels
          });
          const coordRegex = /\{\s*"x"\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*"y"\s*:\s*(-?\d+(?:\.\d+)?)\s*\}/g;
          const allMatches = [...res.answer.matchAll(coordRegex)];
          let pixelCoords = null;
          let allPixelCoords;
          if (allMatches.length > 0 && res.originalSize?.width && res.originalSize?.height) {
            const w = Math.max(1, Number(res.originalSize.width));
            const h = Math.max(1, Number(res.originalSize.height));
            const ox = res.cropApplied ? Number(res.cropApplied.x) : 0;
            const oy = res.cropApplied ? Number(res.cropApplied.y) : 0;
            const toPixel = (nx, ny) => ({
              x: ox + Math.max(0, Math.min(w - 1, Math.round((Number(nx) * w) / 1000))),
              y: oy + Math.max(0, Math.min(h - 1, Math.round((Number(ny) * h) / 1000)))
            });
            const converted = allMatches.map((m) => ({
              normalized: { x: Number(m[1]), y: Number(m[2]) },
              ...toPixel(m[1], m[2])
            }));
            pixelCoords = { x: converted[0].x, y: converted[0].y };
            if (converted.length > 1) {
              allPixelCoords = converted;
            }
          }
          let clicked = null;
          if (click && !imagePath && pixelCoords) {
            const clickRes = await clickWithRetry({ pid, window_id, x: pixelCoords.x, y: pixelCoords.y, delivery_mode });
            clicked = {
              x: pixelCoords.x,
              y: pixelCoords.y,
              isError: Boolean(clickRes.isError),
              result: clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "ok"
            };
          }
          const out = { ...res, pixelCoords, ...(allPixelCoords ? { allPixelCoords } : {}), clicked };
          return replyJson(out);
        } catch (err) {
          return replyError("vision_inspect", `[vision_inspect error] ${err?.message || err}`);
        } finally {
          if (tmpPng) fs.rmSync(tmpPng, { force: true });
        }
      }
  });


  // 上下文节省与共享记忆工具（4 个）


}
