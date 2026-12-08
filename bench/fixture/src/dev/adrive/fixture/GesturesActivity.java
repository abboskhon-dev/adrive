package dev.adrive.fixture;

import android.app.Activity;
import android.content.ClipData;
import android.os.Bundle;
import android.view.DragEvent;
import android.view.Gravity;
import android.view.ScaleGestureDetector;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.Locale;

// Rows that reorder by long-press and drag, and an area that reports its pinch scale.
public class GesturesActivity extends Activity {
  LinearLayout list;
  TextView order, zoom;
  float scale = 1;

  @Override protected void onCreate(Bundle state) {
    super.onCreate(state);
    float dp = getResources().getDisplayMetrics().density;
    LinearLayout root = new LinearLayout(this);
    root.setOrientation(LinearLayout.VERTICAL);
    root.setPadding((int) (16 * dp), (int) (40 * dp), (int) (16 * dp), (int) (16 * dp));
    order = new TextView(this);
    root.addView(order);
    list = new LinearLayout(this);
    list.setOrientation(LinearLayout.VERTICAL);
    for (String name : new String[] {"A", "B", "C", "D", "E"}) {
      TextView row = new TextView(this);
      row.setText("Item " + name);
      row.setGravity(Gravity.CENTER_VERTICAL);
      row.setBackgroundColor(0xffe0e0f0);
      row.setOnLongClickListener(v -> v.startDragAndDrop(ClipData.newPlainText("row", ""), new View.DragShadowBuilder(v), v, 0));
      row.setOnDragListener((target, e) -> {
        if (e.getAction() == DragEvent.ACTION_DROP) {
          int to = list.indexOfChild(target);
          list.removeView((View) e.getLocalState());
          list.addView((View) e.getLocalState(), to);
          showOrder();
        }
        return true;
      });
      LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, (int) (48 * dp));
      lp.bottomMargin = (int) (3 * dp);
      list.addView(row, lp);
    }
    root.addView(list);
    zoom = new TextView(this);
    zoom.setGravity(Gravity.CENTER);
    zoom.setBackgroundColor(0xffd0f0d0);
    zoom.setContentDescription("Zoom");
    ScaleGestureDetector detector = new ScaleGestureDetector(this, new ScaleGestureDetector.SimpleOnScaleGestureListener() {
      @Override public boolean onScale(ScaleGestureDetector d) {
        scale *= d.getScaleFactor();
        zoom.setText(String.format(Locale.ROOT, "scale %.2f", scale));
        return true;
      }
    });
    zoom.setOnTouchListener((v, e) -> detector.onTouchEvent(e));
    zoom.setText("scale 1.00");
    LinearLayout.LayoutParams zp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1);
    zp.topMargin = (int) (8 * dp);
    root.addView(zoom, zp);
    setContentView(root);
    showOrder();
  }

  void showOrder() {
    StringBuilder s = new StringBuilder("order ");
    for (int i = 0; i < list.getChildCount(); i++) s.append(((TextView) list.getChildAt(i)).getText().toString().substring(5));
    order.setText(s);
  }
}
