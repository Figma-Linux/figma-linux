<script lang="ts">
  import { resolve } from "path";
  import { Text, Label, Flex, Grid, ZoomView, ButtonTool } from "Common";
  import { RadioNormal, RadioChecked } from "Common/Icons";
  import { InputText, InputRange } from "Common/Input";
  import { isDev } from "Utils/Common";
  import { getColorPallet } from "Utils/Render";
  import {
    settings,
    creatorTheme,
    modalBounds,
    themeNameError,
    themeAuthorError,
  } from "../../../store";
  import { validateThemeName, validateThemeAuthor } from "../../../validators";

  import Preview from "./Preview.svelte";
  import ColorPalette from "./ColorPalette.svelte";
  import Tutorial from "./Tutorial.svelte";

  export let zIndex: number;

  let zoomViewHeight: number;
  $: {
    if ($modalBounds) {
      zoomViewHeight = $modalBounds.height - 238;
    }
  }

  let bodyHeight: number;
  $: {
    if ($modalBounds) {
      bodyHeight = $modalBounds.height - 94;
    }
  }

  let previewer: HTMLDivElement;
  let maskBounds = { width: 0, height: 0 };

  const previewPreload = `file://${
    isDev
      ? resolve(process.cwd(), "dist/renderer", "themePreviewPreload.js")
      : resolve(__dirname, "renderer", "themePreviewPreload.js")
  }`;

  $: isActive = zIndex === 2;

  function setupPreview(webview: any) {
    let unsubscribe: (() => void) | undefined;
    let initTimer: ReturnType<typeof setTimeout> | undefined;

    const onDomReady = () => {
      if (previewer) {
        const { width, height } = previewer.getBoundingClientRect();
        maskBounds = { width, height };
      }

      if (initTimer) {
        clearTimeout(initTimer);
      }

      initTimer = setTimeout(() => {
        if (unsubscribe) {
          unsubscribe();
        }

        unsubscribe = creatorTheme.subscribe((store) => {
          webview.send("getThemeCreatorPalette", store.theme.palette);
          webview.send("changeZoomFactor", store.zoom);
        });
      }, 1000);
    };

    webview.addEventListener("dom-ready", onDomReady);

    return {
      destroy() {
        webview.removeEventListener("dom-ready", onDomReady);
        if (initTimer) {
          clearTimeout(initTimer);
        }
        if (unsubscribe) {
          unsubscribe();
        }
      },
    };
  }

  $: isValidName = $themeNameError === "";
  $: isValidAuthor = $themeAuthorError === "";
</script>

<div style={`z-index: ${zIndex}; height: ${bodyHeight}px;`}>
  <Grid columns="1fr 2vmin 35vmin">
    <Flex der="column">
      <Flex>
        <Flex der="column" width="-webkit-fill-available">
          <Label>Enter name of new theme</Label>
          <InputText
            bind:value={$creatorTheme.theme.name}
            validator={validateThemeName}
            placeholder="Theme name"
            bind:isValidValue={isValidName}
          />
          <Flex height="20px">
            <Text size="12px" color="var(--bg-window-close)">{$themeNameError}</Text>
          </Flex>
        </Flex>
        <Flex width="120px" />
        <Flex der="column" width="-webkit-fill-available">
          <Label>Enter your name as author</Label>
          <InputText
            bind:value={$creatorTheme.theme.author}
            validator={validateThemeAuthor}
            placeholder="Author name"
            bind:isValidValue={isValidAuthor}
          />
          <Flex height="20px">
            <Text size="12px" color="var(--bg-window-close)">{$themeAuthorError}</Text>
          </Flex>
        </Flex>
      </Flex>
      <Flex der="column">
        <ZoomView
          minZoom={0.2}
          maxZoom={1.5}
          bind:maskBounds
          bind:zoom={$creatorTheme.zoom}
          bind:isMaskActive={$creatorTheme.previewMaskVisible}
          height={`${zoomViewHeight}px`}
        >
          <toolBar slot="toolBar">
            <ButtonTool
              normalBgColor="tarsparent"
              on:buttonClick={creatorTheme.togglePreviewVisible}
            >
              {#if $creatorTheme.previewMaskVisible}
                <RadioChecked color="var(--text)" size="14" />
              {:else}
                <RadioNormal color="var(--text)" size="14" />
              {/if}
            </ButtonTool>
          </toolBar>
          <iframeView
            style={`
              ${getColorPallet($creatorTheme.theme).join(";")};
              z-index: ${$settings.app.useOldPreviewer ? 2 : 0};
              display: ${$settings.app.useOldPreviewer ? "block" : "none"};
              user-select: ${$settings.app.useOldPreviewer ? "all" : "none"};
            `}
          >
            <Preview />
          </iframeView>
          <iframeView
            bind:this={previewer}
            style={`
              z-index: ${$settings.app.useOldPreviewer ? 0 : 2};
              display: ${$settings.app.useOldPreviewer ? "none" : "grid"};
              user-select: ${$settings.app.useOldPreviewer ? "none" : "all"};
            `}
          >
            {#if isActive && !$settings.app.useOldPreviewer}
              {#each [0, 1, 2, 3] as index (index)}
                <webview
                  use:setupPreview
                  preload={previewPreload}
                  style={`
                    user-select: none;
                    width: 1099px;
                    height: 609px;
                  `}
                  title="Figma recent files"
                  src="https://www.figma.com/files/recent"
                />
              {/each}
            {/if}
          </iframeView>
          <Tutorial slot="layout_1" />
        </ZoomView>
        <Flex height="10px" />
        <InputRange bind:value={$creatorTheme.zoom} min={0.2} max={1.5} step={0.05} />
        <Flex der="column" alignItems="center" justifyContent="center">
          <Text padding="8px 0 0 0">{Math.floor($creatorTheme.zoom * 100)}%</Text>
        </Flex>
      </Flex>
    </Flex>
    <Flex />
    <Flex der="column" justifyItems="stretch" width="-webkit-fill-available">
      <Label>Color Palette</Label>
      <colorPaletteDiv style={`height: ${zoomViewHeight + 90}px; overflow: auto;`}>
        <ColorPalette bind:creatorTheme={$creatorTheme.theme} />
      </colorPaletteDiv>
    </Flex>
  </Grid>
</div>

<style>
  div {
    position: absolute;
    background-color: var(--bg-panel);
    width: -webkit-fill-available;
    padding: 32px 32px 8px 32px;
    user-select: none;
  }
  colorPaletteDiv {
    display: block;
  }
  iframeView {
    position: absolute;
    display: grid;
    grid-template-columns: auto auto;
    gap: 2vmin;
    padding: 20px;
  }
  toolBar {
    display: flex;
    background-color: var(--bg-panel);
    border: 1px solid var(--borders);
    padding: 6px;
    border-radius: 3px;
  }
</style>
