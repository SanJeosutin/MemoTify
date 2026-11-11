
/* Desktop harness: fake Host + fake LVGL that records objects, then dumps a PGM per frame.
 * Font metrics approximate the Host (default ~24 px, large ~34 px; 0.55em avg glyph width). */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include "gm_plugin_lvgl_api.h"
#include "gm_plugin_libc.h"

#define MAXO 256
typedef struct _lv_obj_t { int used, kind, x, y, w, h, bg, bgopa, border, bcol, radius, tcol, topa, talign, hidden; const uint8_t *img; int iw, ih; const void *font; struct _lv_obj_t *parent; char text[512]; } O;
struct _lv_font_t { int lh, cw; };
static struct _lv_font_t F_DEF = {24, 12}, F_LARGE = {34, 18};
static O objs[MAXO]; static O rootobj;
static uint32_t now_ms;

static O *newo(O *p, int kind){ for(int i=0;i<MAXO;i++) if(!objs[i].used){ memset(&objs[i],0,sizeof(O)); objs[i].used=1; objs[i].kind=kind; objs[i].parent=p; objs[i].topa=255; objs[i].tcol=15; objs[i].font=&F_DEF; return &objs[i]; } fprintf(stderr,"out of objs\n"); exit(1); }
static void del_tree(O *o){ for(int i=0;i<MAXO;i++) if(objs[i].used && objs[i].parent==o) del_tree(&objs[i]); if(o!=&rootobj) o->used=0; }
static O *root_get(void){ return &rootobj; }
static O *obj_create(O *p){ return newo(p,0); }
static void obj_delete(O *o){ del_tree(o); }
static void obj_clean(O *o){ for(int i=0;i<MAXO;i++) if(objs[i].used && objs[i].parent==o) del_tree(&objs[i]); }
static void set_pos(O *o,int32_t x,int32_t y){ o->x=x; o->y=y; }
static void set_size(O *o,int32_t w,int32_t h){ o->w=w; o->h=h; }
static void align(O *o,gm_plugin_lvgl_align_t a,int32_t x,int32_t y){ (void)a; o->x=x; o->y=y; }
static void addf(O *o,uint32_t f){ if(f & GM_PLUGIN_LVGL_FLAG_HIDDEN) o->hidden=1; } static void clrf(O *o,uint32_t f){ if(f & GM_PLUGIN_LVGL_FLAG_HIDDEN) o->hidden=0; }
static void inval(const O *o){ (void)o; }
static int32_t gw(const O *o){ return o->w; } static int32_t gh(const O *o){ return o->h; }
static void style_set(O *o, uint32_t p, gm_plugin_lvgl_style_value_t v, uint32_t sel){ (void)sel;
  switch(p){ case GM_PLUGIN_LVGL_STYLE_BG_COLOR: o->bg=v.color.full&15; break; case GM_PLUGIN_LVGL_STYLE_BG_OPA: o->bgopa=v.num; break;
  case GM_PLUGIN_LVGL_STYLE_BORDER_WIDTH: o->border=v.num; break; case GM_PLUGIN_LVGL_STYLE_BORDER_COLOR: o->bcol=v.color.full&15; break;
  case GM_PLUGIN_LVGL_STYLE_RADIUS: o->radius=v.num; break; case GM_PLUGIN_LVGL_STYLE_TEXT_COLOR: o->tcol=v.color.full&15; break;
  case GM_PLUGIN_LVGL_STYLE_TEXT_OPA: o->topa=v.num; break; case GM_PLUGIN_LVGL_STYLE_TEXT_ALIGN: o->talign=v.num; break; case GM_PLUGIN_LVGL_STYLE_TEXT_FONT: o->font=v.ptr; break; } }
static O *label_create(O *p){ return newo(p,1); }
static void label_set_text(O *o,const char *t){ strncpy(o->text,t,511); }
static void label_mode(O *o,gm_plugin_lvgl_label_mode_t m){ (void)o;(void)m; }
static O *arc_create(O *p){ return newo(p,2); } static void arc_range(O *o,int16_t a,int16_t b){(void)o;(void)a;(void)b;} static void arc_val(O *o,int16_t v){(void)o;(void)v;}
static O *line_create(O *p){ return newo(p,3); } static void line_pts(O *o,const gm_plugin_lvgl_point_t *p,uint16_t n){(void)o;(void)p;(void)n;}
/* Fake images: remember geometry + payload so the renderer can draw the
 * indexed-4bit pixels exactly as the Host would. */
static O *image_create(O *p, const gm_plugin_lvgl_image_dsc_t *src){
  O *o = newo(p, 4);
  o->img = src ? src->data : 0;
  o->iw = src ? src->width : 0;
  o->ih = src ? src->height : 0;
  return o;
}
static gm_plugin_result_t image_set_source(O *o, const gm_plugin_lvgl_image_dsc_t *src){
  if(!o || !src) return GM_PLUGIN_EINVAL;
  o->img = src->data; o->iw = src->width; o->ih = src->height;
  return 0;
}
static int32_t font_lh(const struct _lv_font_t *f){ return f->lh; }
static int utf8_cps(const char *s, int n){ int c=0; for(int i=0;i<n;i++) if((s[i]&0xC0)!=0x80) c++; return c; }
static void text_size(gm_plugin_lvgl_point_t *sz,const char *t,const struct _lv_font_t *f,int32_t ls,int32_t lsp,int32_t mw,uint8_t fl){(void)ls;(void)lsp;(void)mw;(void)fl; sz->x=utf8_cps(t,strlen(t))*f->cw; sz->y=f->lh; }
static uint32_t next_line(const char *t,const struct _lv_font_t *f,int32_t ls,int32_t mw,int32_t *used,uint8_t fl){ (void)ls;(void)fl;
  int n=strlen(t), lastsp=-1, w=0;
  for(int i=0;i<n;i++){ if((t[i]&0xC0)!=0x80) w+=f->cw; if(t[i]==' ') lastsp=i; if(w>mw){ int cut = lastsp>0 ? lastsp+1 : i; if(used) *used=0; return cut; } }
  if(used) *used=w; return n; }
static void sel(O *o,uint32_t i){(void)o;(void)i;}

static gm_plugin_lvgl_api_t LV;
static void hlog(const char *fmt,...){ va_list a; va_start(a,fmt); fprintf(stderr,"[plugin] "); vfprintf(stderr,fmt,a); fprintf(stderr,"\n"); va_end(a); }
static uint32_t mono(void){ return now_ms; }
static void *halloc(size_t n){ return malloc(n); } static void hfree(void *p){ free(p); }
static gm_plugin_result_t dinfo(gm_plugin_display_info_t *i){ i->width=600; i->height=350; i->refresh_hz=60; i->pixel_format=1; i->logical_display_count=1; return 0; }
static int sent=0; static gm_plugin_result_t bt_send(uint16_t ch,const void *d,uint32_t n){ (void)d; fprintf(stderr,"[bt_send] ch=%04X len=%u\n",ch,n); sent++; return 0; }
static uint8_t batt(void){ return 59; } static bool chg(void){ return false; }
static int brt=5; static bool scr_on(void){return true;} static gm_plugin_result_t scr(bool o){(void)o;return 0;}
static gm_plugin_display_brightness_t bget(void){ return brt; } static gm_plugin_result_t bset(gm_plugin_display_brightness_t l){ fprintf(stderr,"[brightness] %d\n",l); brt=l; return 0; }
static gm_plugin_result_t ablock(bool b){ fprintf(stderr,"[auto-brightness block] %d\n",b); return 0; }
static gm_plugin_libc_extension_api_t LC;
static int my_snprintf(char *d,size_t c,const char *f,...){ va_list a; va_start(a,f); int r=vsnprintf(d,c,f,a); va_end(a); return r; }
static char *my_strncat(char *d,const char *s,size_t n){ return strncat(d,s,n); }
static gm_plugin_result_t ext_get(uint32_t id,const void **api){ if(id==GM_PLUGIN_EXTENSION_LIBC){ *api=&LC; return 0;} *api=0; return GM_PLUGIN_ENOTSUP; }

static gm_plugin_host_api_t HOST;
static gm_plugin_descriptor_t DESC;

/* ---- render ---- */
static unsigned char fb[350][600];
static int absx(O *o){ int x=0; for(O *p=o; p && p!=&rootobj; p=p->parent) x+=p->x; return x; }
static int absy(O *o){ int y=0; for(O *p=o; p && p!=&rootobj; p=p->parent) y+=p->y; return y; }
static void px_put(int x,int y,int g,int a){ if(x<0||y<0||x>=600||y>=350) return; fb[y][x] = (unsigned char)((fb[y][x]*(255-a) + g*a)/255); }
static int inside_round(int x,int y,int w,int h,int r){ if(r<=0) return 1; int cx = x<r? r : (x>=w-r? w-r-1 : x); int cy = y<r? r : (y>=h-r? h-r-1 : y); int dx=x-cx, dy=y-cy; return dx*dx+dy*dy <= r*r; }
static void draw_obj(O *o){
  int X=absx(o), Y=absy(o);
  if(o->hidden) return;
  if(o->kind==0){
    for(int y=0;y<o->h;y++) for(int x=0;x<o->w;x++){ if(!inside_round(x,y,o->w,o->h,o->radius)) continue;
      int edge = o->border>0 && !(inside_round(x-o->border,y-o->border,o->w-2*o->border,o->h-2*o->border,o->radius>o->border?o->radius-o->border:0) && x>=o->border && y>=o->border && x<o->w-o->border && y<o->h-o->border);
      if(edge) px_put(X+x,Y+y,o->bcol,255); else if(o->bgopa) px_put(X+x,Y+y,o->bg,o->bgopa); }
  } else if(o->kind==1 && o->text[0]){
    const struct _lv_font_t *f=o->font; int n=strlen(o->text), cps=utf8_cps(o->text,n);
    int maxc = o->w / f->cw; int show = cps>maxc? maxc: cps;
    int tw = show*f->cw; int off = o->talign==3 ? o->w-tw : (o->talign==2 ? (o->w-tw)/2 : 0);
    /* glyph boxes: draw each glyph as a filled cap-height block so layout/alpha is visible */
    for(int c=0;c<show;c++){ int gx = X + off + c*f->cw; int top=Y+f->lh/5, bot=Y+f->lh*4/5;
      for(int y=top;y<bot;y++) for(int x=gx+1;x<gx+f->cw-2;x++) px_put(x,y,o->tcol,o->topa*3/4); }
  } else if(o->kind==4 && o->img && o->iw>0 && o->ih>0){
    const uint8_t *pdata = o->img + 64;             /* skip the BGRA palette */
    int rowb = (o->iw + 1) / 2;
    for(int y=0;y<o->ih;y++) for(int x=0;x<o->iw;x++){
      uint8_t b = pdata[y*rowb + (x>>1)];
      int idx = (x & 1) ? (b & 0x0f) : (b >> 4);    /* even x = high nibble */
      px_put(X+x, Y+y, idx, 255);
    }
  }
  for(int i=0;i<MAXO;i++) if(objs[i].used && objs[i].parent==o) draw_obj(&objs[i]);
}
static void dump(const char *name){
  memset(fb,0,sizeof fb); for(int i=0;i<MAXO;i++) if(objs[i].used && objs[i].parent==&rootobj) draw_obj(&objs[i]);
  FILE *f=fopen(name,"wb"); fprintf(f,"P5 600 350 15\n"); fwrite(fb,1,sizeof fb,f); fclose(f);
}
static void list(const char *tag){
  fprintf(stderr,"--- %s ---\n",tag);
  for(int i=0;i<MAXO;i++){ O *o=&objs[i]; if(!o->used) continue; if(o->kind==4) fprintf(stderr,"  image x=%3d y=%3d w=%3d h=%3d%s\n", absx(o),absy(o),o->iw,o->ih, o->hidden?" [hidden]":"");
    else fprintf(stderr,"  %s x=%3d y=%3d w=%3d h=%3d%s opa=%3d%s '%s'\n", o->kind==1?"label":"rect ", absx(o),absy(o),o->w,o->h, o->border?" [border]":"", o->kind==1?o->topa:o->bgopa, o->hidden?" [hidden]":"", o->text); }
}

static void msg(uint16_t ch,const uint8_t *d,uint32_t n){ gm_plugin_event_t e; memset(&e,0,sizeof e); e.struct_size=sizeof e; e.type=GM_PLUGIN_EVENT_BT_MESSAGE; e.data.bt.channel=ch; e.data.bt.data=d; e.data.bt.length=n; DESC.on_event(DESC.context,&e); }
static void run(uint32_t ms){ while(ms){ uint32_t s= ms>16?16:ms; now_ms+=s; DESC.on_loop(DESC.context,s); ms-=s; } }
static void line(const char *t,uint32_t dur,uint8_t fl){ uint8_t b[300]; b[0]=dur>>24;b[1]=dur>>16;b[2]=dur>>8;b[3]=dur; b[4]=fl; size_t n=strlen(t); memcpy(b+5,t,n); msg(0x4D03,b,5+n); }

int main(void){
  LV.struct_size=GM_PLUGIN_LVGL_API_1_1_SIZE; LV.api_version=GM_PLUGIN_LVGL_API_VERSION;
  LV.root_get=root_get; LV.obj_create=obj_create; LV.obj_delete=obj_delete; LV.obj_clean=obj_clean; LV.obj_set_pos=set_pos; LV.obj_set_size=set_size;
  LV.obj_align=align; LV.obj_add_flag=addf; LV.obj_clear_flag=clrf; LV.obj_invalidate=inval; LV.obj_get_width=gw; LV.obj_get_height=gh; LV.style_set=style_set;
  LV.label_create=label_create; LV.label_set_text=label_set_text; LV.label_set_long_mode=label_mode; LV.arc_create=arc_create; LV.arc_set_range=arc_range; LV.arc_set_value=arc_val;
  LV.line_create=line_create; LV.line_set_points=line_pts; LV.font_default=&F_DEF; LV.font_large=&F_LARGE; LV.font_get_line_height=font_lh; LV.text_get_size=text_size;
  LV.text_get_next_line=next_line; LV.label_set_selection_start=sel; LV.label_set_selection_end=sel;
  LV.image_create=image_create; LV.image_set_source=image_set_source;
  LC.memcpy=memcpy; LC.memmove=memmove; LC.memset=memset; LC.memcmp=memcmp; LC.strlen=strlen; LC.strncpy=strncpy; LC.strcmp=strcmp; LC.strncat=my_strncat; LC.snprintf=my_snprintf;
  HOST.struct_size=GM_PLUGIN_HOST_API_MIN_SIZE; HOST.abi_version=GM_PLUGIN_ABI_VERSION;
  HOST.capabilities=GM_PLUGIN_CAP_BLUETOOTH|GM_PLUGIN_CAP_DEVICE_STATE|GM_PLUGIN_CAP_DISPLAY_CONTROL;
  HOST.log=hlog; HOST.monotonic_ms=mono; HOST.alloc=halloc; HOST.free=hfree; HOST.display_get_info=dinfo; HOST.graphics.lvgl=&LV; HOST.bt_send=bt_send;
  HOST.battery_percent=batt; HOST.battery_charging=chg; HOST.extension_get=ext_get;
  HOST.display_control.screen_is_on=scr_on; HOST.display_control.screen_turn_on=scr; HOST.display_control.brightness_get=bget; HOST.display_control.brightness_set=bset; HOST.display_control.auto_brightness_block=ablock;
  DESC.struct_size=GM_PLUGIN_DESCRIPTOR_MIN_SIZE;
  if(gm_plugin_entry(&HOST,&DESC)!=0){ fprintf(stderr,"entry failed\n"); return 1; }
  if(DESC.on_start(DESC.context)!=0){ fprintf(stderr,"start failed\n"); return 1; }
  run(1100);
  { const char *t="Splinter (with salem ilese)", *a="MYRNE, salem ilese"; uint8_t b[200]; uint32_t d=223511; b[0]=d>>24;b[1]=d>>16;b[2]=d>>8;b[3]=d; b[4]=strlen(t); memcpy(b+5,t,b[4]); b[5+b[4]]=strlen(a); memcpy(b+6+b[4],a,strlen(a)); msg(0x4D01,b,6+b[4]+strlen(a)); }
  { uint8_t b[5]={0,1,0x8F,0x10,1}; msg(0x4D02,b,5); }   /* 102.16 s, playing */
  { uint8_t b[5]={15,31,0,82,0}; msg(0x4D04,b,5); }                 /* 15:31, phone 82% */
  { uint8_t b[6]={1,2,0x07,0,10,25}; msg(0x4D05,b,6); }             /* M, 2 history, bar+times+track, left, bright 10, 2.5s */
  { /* 32x32 diagonal-gradient cover: proves palette + nibble order visually. */
    static uint8_t cov[3 + 64 + 16*32];
    cov[0]=32; cov[1]=32; cov[2]=0;
    for(int i=0;i<16;i++){ int v=i*17; cov[3+i*4]=v; cov[3+i*4+1]=v; cov[3+i*4+2]=v; cov[3+i*4+3]=255; }
    for(int y=0;y<32;y++) for(int x=0;x<32;x++){
      int idx=((x+y)*15)/62, at=3+64+y*16+(x>>1);
      cov[at] = (x&1) ? (cov[at]&0xf0)|idx : (cov[at]&0x0f)|(idx<<4);
    }
    msg(0x4D06, cov, sizeof cov);
  }
  line("I keep pulling at the splinter",3000,1);
  run(400); line("Every time I try to let you go",3200,0);
  run(170); dump("frame_mid_anim.pgm"); list("mid animation");
  run(400); line("And it only digs in deeper, deeper than you know it ever could",6000,0);
  run(500); dump("frame_steady.pgm"); list("steady (3 lines, long current line split)");
  run(6000); list("after split chunk advanced");
  dump("frame_split2.pgm");
  { uint8_t b[6]={0,0,0x08,1,0,7}; msg(0x4D05,b,6); }   /* S, no history, inverted, centred, auto, 0.7s */
  run(50); dump("frame_minimal_inverted.pgm"); list("minimal + inverted");
  return 0;
}
